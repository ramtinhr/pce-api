import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';
import { isNationalId, normalizePhone, normalizeUserInput } from '../src/shared/services/users.js';
import { ALLOW_ALL } from './allowAll.js';
import { exchangeDb } from './pglite.js';

const WALLET = { 'x-marketbot-intent': 'wallet-operation' };

const quietRedis = {
  async get() { return null; },
  async ping() { return 'PONG'; },
  async smembers() { return []; },
  async scan() { return ['0', []]; },
  async mget() { return []; },
};

class CancellingExchange extends EventEmitter {
  constructor() {
    super();
    this.cancelled = [];
  }
  status() { return { configured: true, connected: true, error: null, since: null }; }
  depth() { return null; }
  symbols() { return []; }
  tradingMode() { return null; }
  async cancel(value) {
    this.cancelled.push(value);
    return { rejected_reason: '', orders: [], trades: [] };
  }
  async close() {}
}

async function setup() {
  const pg = await exchangeDb();
  const exchange = new CancellingExchange();
  const app = await buildApp({ pg, redis: quietRedis, exchange, logger: false, auth: ALLOW_ALL });
  const call = async (method, url, payload, headers) => {
    headers={ 'x-marketbot-intent':'backoffice-operation','idempotency-key':randomUUID(),...headers };
    if(payload && (url.endsWith('/unfreeze') || (url.endsWith('/debit') && payload.source==='frozen')) && !payload.reservation_id) {
      const base=url.replace(/\/(unfreeze|debit)$/,'');
      const holds=(await app.inject(`/backoffice/v1${base}/reservations`)).json().reservations;
      payload={...payload,reservation_id:holds.find(h=>h.purpose==='admin_hold' && h.remaining_amount!=='0')?.id};
    }
    const res = await app.inject({ method, url: `/backoffice/v1${url}`, payload, headers });
    return { status: res.statusCode, body: res.json() };
  };
  return { app, pg, exchange, call, close: async () => { await app.close(); await pg.end(); } };
}

/** Every wallet equals the sum of its ledger entries. */
async function assertLedgerBalances(pg) {
  const { rows } = await pg.query(
    `SELECT w.asset FROM exchange.wallets w LEFT JOIN exchange.wallet_entries e ON e.wallet_id = w.id
      GROUP BY w.id, w.asset, w.available, w.frozen, w.locked
     HAVING w.available <> COALESCE(SUM(e.available_delta), 0) OR w.frozen <> COALESCE(SUM(e.frozen_delta), 0)
         OR w.locked <> COALESCE(SUM(e.locked_delta), 0)`,
  );
  assert.deepEqual(rows, [], 'a wallet differs from its ledger');
}

test('phone numbers, national codes and profile fields are checked and normalized', () => {
  assert.equal(normalizePhone('0912 123 4567'), '+989121234567');
  assert.equal(normalizePhone('۰۹۱۲۱۲۳۴۵۶۷'), '+989121234567');
  assert.equal(normalizePhone('0044 20 7946 0958'), '+442079460958');
  assert.equal(normalizePhone('12345'), null);

  assert.equal(isNationalId('0013542419'), true);
  assert.equal(isNationalId('0013542418'), false);
  assert.equal(isNationalId('1111111111'), false);

  const v = normalizeUserInput(
    { username: 'Ali.R', first_name: ' Ali ', last_name: 'Rezaei', email: 'Ali@Example.COM', phone: '09121234567', national_id: '۰۰۱۳۵۴۲۴۱۹' },
    { create: true },
  );
  assert.deepEqual(v, {
    username: 'ali.r', first_name: 'Ali', last_name: 'Rezaei', email: 'ali@example.com', phone: '+989121234567',
    national_id: '0013542419', display_name: 'Ali Rezaei', is_demo: false, status: 'active',
  });

  const bad = [
    [{ username: 'x' }, /username/],
    [{ username: 'okname', email: 'nope' }, /email/],
    [{ username: 'okname', national_id: '123' }, /national_id/],
    [{ username: 'okname', birth_date: '2001-02-30' }, /birth_date/],
    [{ username: 'okname', kyc_level: 4 }, /kyc_level/],
    [{ username: 'okname', status: 'suspended' }, /active or pending/],
    [{ username: 'okname', balance: 5 }, /unknown field: balance/],
  ];
  for (const [body, message] of bad) assert.throws(() => normalizeUserInput(body, { create: true }), message, JSON.stringify(body));
  assert.throws(() => normalizeUserInput({ username: 'renamed' }), /fixed at creation/);
  assert.throws(() => normalizeUserInput({}), /nothing to change/);
});

test('users are created, found, edited, and their contact details stay unique', async () => {
  const { call, close } = await setup();

  let res = await call('POST', '/users', { username: 'sara', first_name: 'Sara', last_name: 'Ahmadi', email: 'sara@example.com', phone: '09121234567' });
  assert.equal(res.status, 201);
  const sara = res.body.user;
  assert.equal(sara.display_name, 'Sara Ahmadi');
  assert.equal(sara.status, 'active');
  assert.equal(sara.kyc_level, 0);
  assert.equal(sara.created_by, 'admin:test');

  res = await call('POST', '/users', { username: 'other', email: 'SARA@example.com' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /email already exists/);
  res = await call('POST', '/users', { username: 'sara' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /username already exists/);

  await call('POST', '/users', { username: 'reza', status: 'pending', is_demo: true });
  res = await call('GET', '/users?status=pending');
  assert.deepEqual(res.body.users.map((u) => u.username), ['reza']);
  res = await call('GET', '/users?q=ahmadi');
  assert.equal(res.body.total, 1);
  assert.equal(res.body.users[0].id, sara.id);

  res = await call('PATCH', `/users/${sara.id}`, { kyc_level: 2 });
  assert.equal(res.status, 400);
  res = await call('PATCH', `/users/${sara.id}`, { phone: null, birth_date: '1990-05-17' });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.kyc_level, 0);
  assert.equal(res.body.user.phone, null);
  assert.equal(res.body.user.birth_date, '1990-05-17');

  res = await call('GET', `/users/${sara.id}`);
  assert.deepEqual(res.body.wallets, []);
  res = await call('GET', '/users/00000000-0000-4000-8000-000000000000');
  assert.equal(res.status, 404);
  await close();
});

test('credit, debit, freeze and unfreeze move money once each, and the ledger matches', async () => {
  const { call, pg, close } = await setup();
  const { body: { user } } = await call('POST', '/users', { username: 'trader' });
  const url = (path) => `/users/${user.id}/wallets/usdt/${path}`;

  let res = await call('POST', url('credit'), { amount: '100', reason: 'deposit' });
  assert.equal(res.status, 403, 'money needs the intent header');

  res = await call('POST', url('credit'), { amount: '100', reason: 'bank deposit', reference_type: 'deposit', reference_id: 'tx-1' }, WALLET);
  assert.equal(res.status, 201);
  assert.equal(res.body.wallet.asset, 'USDT', 'a credit opens the wallet');
  assert.equal(res.body.wallet.available, '100');
  assert.equal(res.body.entry.kind, 'credit');
  assert.equal(res.body.entry.actor, 'admin:test');

  res = await call('POST', url('freeze'), { amount: '30', reason: 'compliance hold' }, WALLET);
  assert.deepEqual([res.body.wallet.available, res.body.wallet.frozen], ['70', '30']);

  res = await call('POST', url('debit'), { amount: '80', reason: 'withdrawal' }, WALLET);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /insufficient available USDT: the wallet has 70, this needs 80/);

  res = await call('POST', url('debit'), { amount: '10', reason: 'seized', source: 'frozen' }, WALLET);
  assert.deepEqual([res.body.wallet.available, res.body.wallet.frozen], ['70', '20']);

  res = await call('POST', url('unfreeze'), { amount: '20', reason: 'cleared' }, WALLET);
  assert.deepEqual([res.body.wallet.available, res.body.wallet.frozen], ['90', '0']);

  res = await call('POST', url('debit'), { amount: '0.5', reason: 'withdrawal' }, WALLET);
  assert.equal(res.body.wallet.available, '89.5');

  res = await call('POST', url('debit'), { amount: '-5', reason: 'x' }, WALLET);
  assert.equal(res.status, 400);
  res = await call('POST', url('credit'), { amount: '5' }, WALLET);
  assert.match(res.body.error, /reason is required/);

  res = await call('GET', `/users/${user.id}/entries?asset=USDT&limit=3`);
  assert.deepEqual(res.body.entries.map((e) => e.kind), ['debit', 'unfreeze', 'debit']);
  res = await call('GET', `/users/${user.id}/entries?before=${res.body.next_before}`);
  assert.deepEqual(res.body.entries.map((e) => e.kind), ['freeze', 'credit']);
  assert.equal(res.body.next_before, null);

  await assertLedgerBalances(pg);
  await close();
});

test('a repeated Idempotency-Key moves money once, and refuses a different request', async () => {
  const { call, close } = await setup();
  const { body: { user } } = await call('POST', '/users', { username: 'payee' });
  const url = `/users/${user.id}/wallets/IRT/credit`;
  const headers = { ...WALLET, 'idempotency-key': 'deposit-2026-10-03-0001' };

  const first = await call('POST', url, { amount: '1000', reason: 'deposit' }, headers);
  const again = await call('POST', url, { amount: '1000', reason: 'deposit' }, headers);
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.entry.id, first.body.entry.id);
  assert.equal(again.body.wallet.available, '1000');

  const different = await call('POST', url, { amount: '999', reason: 'deposit' }, headers);
  assert.equal(different.status, 409);
  assert.match(different.body.error, /different request/);
  await close();
});

test('a frozen wallet takes credits but cannot be debited; closing needs it empty', async () => {
  const { call, close } = await setup();
  const { body: { user } } = await call('POST', '/users', { username: 'holder' });
  const base = `/users/${user.id}/wallets/USDT`;
  await call('POST', `${base}/credit`, { amount: '5', reason: 'deposit' }, WALLET);

  let res = await call('POST', `${base}/status`, { status: 'frozen' }, WALLET);
  assert.match(res.body.error, /reason is required/);
  res = await call('POST', `${base}/status`, { status: 'frozen', reason: 'court order' }, WALLET);
  assert.equal(res.body.wallet.status, 'frozen');
  assert.equal(res.body.wallet.status_reason, 'court order');

  res = await call('POST', `${base}/credit`, { amount: '1', reason: 'incoming' }, WALLET);
  assert.equal(res.status, 201);
  res = await call('POST', `${base}/debit`, { amount: '1', reason: 'withdrawal' }, WALLET);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /frozen - it cannot be debited/);

  res = await call('POST', `${base}/status`, { status: 'closed', reason: 'done' }, WALLET);
  assert.match(res.body.error, /still holds funds/);
  res = await call('POST', `${base}/status`, { status: 'active' }, WALLET);
  assert.equal(res.body.wallet.status, 'active');
  await close();
});

test('suspending cancels open orders; closing needs empty wallets and is final', async () => {
  const { call, pg, exchange, close } = await setup();
  const { body: { user } } = await call('POST', '/users', { username: 'leaver' });
  await call('POST', `/users/${user.id}/wallets/IRT/credit`, { amount: '50', reason: 'deposit' }, WALLET);
  await pg.query(
    `INSERT INTO exchange.orders (id, user_id, symbol, side, price, quantity, status, created_at, updated_at)
     VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', $1, 'USDT_IRT', 'buy', 1, 1, 'open', now(), now())`,
    [user.id],
  );

  let res = await call('POST', `/users/${user.id}/status`, { status: 'suspended' });
  assert.match(res.body.error, /reason is required/);
  res = await call('POST', `/users/${user.id}/status`, { status: 'suspended', reason: 'fraud review' });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.status, 'suspended');
  assert.equal(res.body.previous_status, 'active');
  assert.equal(res.body.cancelled_orders.requested, 1);
  assert.deepEqual(exchange.cancelled.map((c) => c.order_id), ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']);

  res = await call('POST', `/users/${user.id}/status`, { status: 'closed', reason: 'left' });
  assert.match(res.body.error, /1 open order/);
  await pg.query(`UPDATE exchange.orders SET status = 'cancelled' WHERE user_id = $1`, [user.id]);
  res = await call('POST', `/users/${user.id}/status`, { status: 'closed', reason: 'left' });
  assert.match(res.body.error, /still holds funds in: IRT/);

  await call('POST', `/users/${user.id}/wallets/IRT/debit`, { amount: '50', reason: 'paid out' }, WALLET);
  res = await call('POST', `/users/${user.id}/status`, { status: 'closed', reason: 'left' });
  assert.equal(res.body.user.status, 'closed');
  res = await call('GET', `/users/${user.id}/wallets`);
  assert.deepEqual(res.body.wallets.map((w) => w.status), ['closed']);

  res = await call('POST', `/users/${user.id}/status`, { status: 'active' });
  assert.match(res.body.error, /a closed user cannot become active/);
  res = await call('PATCH', `/users/${user.id}`, { note: 'x' });
  assert.equal(res.status, 409);
  res = await call('POST', `/users/${user.id}/wallets/IRT/credit`, { amount: '1', reason: 'x' }, WALLET);
  assert.match(res.body.error, /user is closed/);
  await close();
});

test('test funds for a demo user are wallet credits from the faucet', async () => {
  const { app, call, close } = await setup();
  const { body: { user } } = await call('POST', '/users', { username: 'demo', is_demo: true });
  app.exchange.depth = () => ({ symbol: 'USDT_IRT', last_price: '100000', bids: [], asks: [] });

  const res = await call('POST', `/exchange/users/${user.id}/faucet`, { symbol: 'USDT_IRT' }, { 'x-marketbot-intent': 'market-order' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.credited, { IRT: 1_000_000_000, USDT: 10000 });
  assert.deepEqual(res.body.balances.map((b) => [b.asset, b.available]), [['IRT', '1000000000'], ['USDT', '10000']]);

  const { body } = await call('GET', `/users/${user.id}/entries`);
  assert.deepEqual(body.entries.map((e) => [e.kind, e.reference_type, e.asset]), [['credit', 'faucet', 'USDT'], ['credit', 'faucet', 'IRT']]);
  await close();
});
