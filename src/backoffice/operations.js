import { requireBackoffice } from './http/authentication.js';
import { authRoutes, publicAuthRoutes } from './http/routes/auth.js';
import userRoutes from './http/routes/users.js';
import withdrawalRoutes from './http/routes/withdrawals.js';
import p2pRoutes from './http/routes/p2p.js';
import cryptoRoutes from './http/routes/crypto.js';
import operationRecords from './http/routes/operation-records.js';

/** Customer operations API. Trading bot and provider controls are deliberately absent. */
export default async function operationsModule(app, { auth }) {
  app.decorate('auth', auth);
  await app.register(publicAuthRoutes({ auth }));
  await app.register(async api => {
    api.addHook('onRequest', requireBackoffice(auth));
    api.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); });
    await api.register(authRoutes({ auth }));
    await api.register(userRoutes);
    await api.register(withdrawalRoutes);
    await api.register(p2pRoutes);
    await api.register(cryptoRoutes);
    await api.register(operationRecords);
  });
}
