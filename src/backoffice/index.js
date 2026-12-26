import { SecuredCreditRequests } from '../shared/services/securedCredit.js';
import operationRecords from './http/routes/operation-records.js';
import p2pRoutes from './http/routes/p2p.js';
import cryptoRoutes from './http/routes/crypto.js';
import { requireBackoffice } from './http/authentication.js';
import { authRoutes, publicAuthRoutes } from './http/routes/auth.js';
import botRoutes from './http/routes/bot.js';
import exchangeRoutes from './http/routes/exchange.js';
import manualRoutes from './http/routes/manual.js';
import marketRoutes from './http/routes/market.js';
import opportunityRoutes from './http/routes/opportunities.js';
import profitRoutes from './http/routes/profit.js';
import providerSettingsRoutes from './http/routes/providers.js';
import recordRoutes from './http/routes/records.js';
import statisticsRoutes from './http/routes/statistics.js';
import referralRoutes from './http/routes/referrals.js';
import feeGroupRoutes from './http/routes/fee-groups.js';
import userRoutes from './http/routes/users.js';
import withdrawalRoutes from './http/routes/withdrawals.js';

/** Backoffice composition root: cookie-authenticated operations only. */
export default async function backofficeModule(app, { auth }) {
  auth.log ??= app.log;
  app.decorate('auth', auth);
  await app.register(publicAuthRoutes({ auth }), {});

  await app.register(async (api) => {
    // Before any route in this scope, the exchange WebSocket included: a hook
    // that answers stops the upgrade.
    api.addHook('onRequest', requireBackoffice(auth));
    await api.register(authRoutes({ auth }));
    await api.register(marketRoutes);
    await api.register(recordRoutes);
    await api.register(profitRoutes);
    await api.register(opportunityRoutes);
    await api.register(statisticsRoutes);
    await api.register(botRoutes);
    await api.register(manualRoutes);
    await api.register(providerSettingsRoutes);
    await api.register(exchangeRoutes);
    await api.register(operationRecords);
    await api.register(userRoutes);
    await api.register(referralRoutes);
    await api.register(feeGroupRoutes);
    const creditRequests = new SecuredCreditRequests(api.pg);
    api.get('/secured-credit/requests', async (req, reply) => {
      const offset = Number(req.query.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        return reply.code(400).send({ error: 'invalid request offset' });
      return creditRequests.list(null, offset);
    });
    await api.register(withdrawalRoutes);
    await api.register(p2pRoutes);
    await api.register(cryptoRoutes);
  }, {});
}
