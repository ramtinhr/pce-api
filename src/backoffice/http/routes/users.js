// Exchange users and their wallets, for admins. The HTTP layer only: what a
// request may ask for is decided in lib/users.js and lib/wallets.js.
//
//   GET    /users                                list (status, q, is_demo, kyc_level, limit, offset)
//   POST   /users                                create
//   GET    /users/:id                            profile and wallets
//   PATCH  /users/:id                            profile
//   POST   /users/:id/status                     activate, suspend or close
//   GET    /users/:id/wallets                    every wallet
//   POST   /users/:id/wallets                    open a wallet for an asset
//   GET    /users/:id/wallets/:asset             one wallet
//   POST   /users/:id/wallets/:asset/status      freeze, unfreeze, close or reopen the wallet
//   POST   /users/:id/wallets/:asset/credit      \
//   POST   /users/:id/wallets/:asset/debit        | move money; Idempotency-Key honoured
//   POST   /users/:id/wallets/:asset/freeze       |
//   POST   /users/:id/wallets/:asset/unfreeze    /
//   GET    /users/:id/entries                    the ledger (asset, kind, before, limit)

import { normalizeAsset } from '../../../shared/services/wallets.js';
import { listReservations } from '../../../shared/services/reservations.js';
import { cancelOpenOrders } from '../../../shared/infrastructure/exchange.js';
import { exchangeDbError } from '../../../shared/domain/errors.js';
import { NO_CACHE, parseGoBool, parseIntParam } from '../../../shared/utils/format.js';

// Money only moves with this header, which a cross-site form cannot send.
export const INTENT_HEADER = 'x-marketbot-intent';
export const INTENT_VALUE = 'wallet-operation';
const IDEMPOTENCY_HEADER = 'idempotency-key';

const MOVEMENTS = ['credit', 'debit', 'freeze', 'unfreeze'];

function requireIntent(req, reply) {
  if (req.headers[INTENT_HEADER] === INTENT_VALUE) return true;
  reply.code(403).send({ error: `missing ${INTENT_HEADER}: ${INTENT_VALUE} header - wallets are only changed from the dashboard` });
  return false;
}

const actorOf = (req) => `admin:${req.admin.username}`;

/** @param {import('fastify').FastifyInstance} app */
export default async function userRoutes(app) {
  const { users, wallets } = app;

  app.addHook('onSend', async (req, reply) => {
    reply.header('cache-control', NO_CACHE);
  });

  app.get('/users', async (req) => {
    const q = req.query;
    let isDemo;
    if (q.is_demo !== undefined) {
      isDemo = parseGoBool(q.is_demo);
      if (isDemo === null) throw Object.assign(new Error('is_demo must be true or false'), { statusCode: 400 });
    }
    const kycLevel = q.kyc_level === undefined ? undefined : parseIntParam(q.kyc_level, { min: 0, max: 3, fallback: -1 });
    if (kycLevel === -1) throw Object.assign(new Error('kyc_level must be 0, 1, 2 or 3'), { statusCode: 400 });
    const limit = parseIntParam(q.limit, { max: 200, fallback: 50 });
    const offset = parseIntParam(q.offset, { min: 0, fallback: 0 });
    const page = await users.list({ status: q.status, q: q.q, isDemo, kycLevel, limit, offset });
    return { ...page, limit, offset };
  });

  app.post('/users', async (req, reply) => {
    const user = await users.create(req.body, actorOf(req));
    req.log.info({ by: req.admin.username, user: user.username, id: user.id }, 'exchange user created');
    return reply.code(201).send({ user });
  });

  app.get('/users/:id', async (req) => {
    const user = await users.get(req.params.id);
    return { user, wallets: await wallets.list(user.id) };
  });

  app.patch('/users/:id', async (req) => {
    const user = await users.update(req.params.id, req.body);
    req.log.info({ by: req.admin.username, id: user.id, fields: Object.keys(req.body || {}) }, 'exchange user updated');
    return { user };
  });

  // Suspending also cancels the user's open orders: a suspended user cannot
  // place orders, and should not keep trading through ones already resting.
  app.post('/users/:id/status', async (req) => {
    const result = await users.setStatus(req.params.id, req.body);
    req.log.warn(
      { by: req.admin.username, id: result.user.id, from: result.previous_status, to: result.user.status, reason: result.user.status_reason },
      'exchange user status changed',
    );
    if (result.user.status !== 'suspended') return result;
    try {
      return { ...result, cancelled_orders: await cancelOpenOrders({ pg: app.pg, exchange: app.exchange, userId: result.user.id }) };
    } catch (err) {
      throw exchangeDbError(err);
    }
  });

  // Uses the same account records as the Mini App, scoped to the exchange user.
  app.get('/users/:id/bank-accounts', async (req) => {
    await users.get(req.params.id);
    return { accounts: await app.bankAccounts.list(req.params.id) };
  });
  app.post('/users/:id/bank-accounts', async (req, reply) => {
    await users.get(req.params.id);
    return reply.code(201).send({ account: await app.bankAccounts.add(req.params.id, req.body) });
  });
  app.delete('/users/:id/bank-accounts/:accountId', async (req, reply) => {
    await users.get(req.params.id);
    await app.bankAccounts.remove(req.params.id, req.params.accountId);
    return reply.code(204).send();
  });

  app.get('/users/:id/wallets', async (req) => ({ wallets: await wallets.list(req.params.id) }));

  app.post('/users/:id/wallets', async (req, reply) => {
    const { wallet, created } = await wallets.open(req.params.id, req.body?.asset);
    if (created) req.log.info({ by: req.admin.username, user: req.params.id, asset: wallet.asset }, 'wallet opened');
    return reply.code(created ? 201 : 200).send({ wallet, created });
  });

  app.get('/users/:id/wallets/:asset', async (req) => ({ wallet: await wallets.get(req.params.id, req.params.asset) }));

  app.get('/users/:id/wallets/:asset/reservations',async req=>{
    await users.get(req.params.id);
    return {reservations:await listReservations(app.pg,req.params.id,normalizeAsset(req.params.asset))};
  });

  app.post('/users/:id/wallets/:asset/status', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const result = await wallets.setStatus(req.params.id, req.params.asset, req.body);
    req.log.warn(
      { by: req.admin.username, user: req.params.id, asset: result.wallet.asset, from: result.previous_status, to: result.wallet.status },
      'wallet status changed',
    );
    return result;
  });

  for (const kind of MOVEMENTS) {
    app.post(`/users/:id/wallets/:asset/${kind}`, async (req, reply) => {
      if (!requireIntent(req, reply)) return reply;
      const result = await wallets.move(kind, req.params.id, req.params.asset, req.body, actorOf(req), req.headers[IDEMPOTENCY_HEADER]);
      if (!result.replayed) {
        const e = result.entry;
        req.log.info({ by: req.admin.username, user: e.user_id, asset: e.asset, kind, amount: e.amount, entry: e.id }, 'wallet movement');
      }
      return reply.code(result.replayed ? 200 : 201).send(result);
    });
  }

  app.get('/users/:id/entries', async (req) => {
    const q = req.query;
    const limit = parseIntParam(q.limit, { max: 500, fallback: 50 });
    const before = q.before === undefined ? undefined : parseIntParam(q.before, { fallback: 0 });
    return wallets.entries(req.params.id, { asset: q.asset, kind: q.kind, before, limit });
  });
}
