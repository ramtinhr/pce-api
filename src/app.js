import { BankAccounts } from './lib/bankAccounts.js';
import Fastify, { LogController } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';

import { docsRoutes } from './docs.js';
import { AuthStore } from './lib/auth.js';
import { BotClient } from './lib/bot.js';
import { NoExchange } from './lib/exchange.js';
import { ExchangeHub } from './lib/exchangeHub.js';
import { PriceReader } from './lib/prices.js';
import { authRoutes, publicAuthRoutes, requireAdmin } from './routes/auth.js';
import botRoutes from './routes/bot.js';
import exchangeRoutes from './routes/exchange.js';
import manualRoutes from './routes/manual.js';
import marketRoutes from './routes/market.js';
import opportunityRoutes from './routes/opportunities.js';
import profitRoutes from './routes/profit.js';
import providerSettingsRoutes from './routes/providers.js';
import recordRoutes from './routes/records.js';
import statisticsRoutes from './routes/statistics.js';
import userRoutes from './routes/users.js';
import withdrawalRoutes from './routes/withdrawals.js';
import { UserService } from './lib/users.js';
import { WalletService } from './lib/wallets.js';

/**
 * Builds the API server around already-connected clients, so tests can
 * pass in fakes and the entrypoint owns connection lifecycles.
 *
 * `exchange` is the Kafka bridge to marketbot-engine's exchange (lib/exchange.js);
 * without one, the market page's API answers 503 and everything else works.
 *
 * `auth` holds the dashboard's admins and sessions (lib/auth.js); every route
 * under /api/v1 except sign-in and sign-out needs one of its sessions.
 *
 * `docs` serves the API reference at /docs (src/docs.js).
 *
 * @param {{ pg: import('pg').Pool, redis: import('ioredis').Redis, exchange?: object, auth?: object, logger?: object|boolean, docs?: boolean }} deps
 */
export async function buildApp({ pg, redis, exchange = new NoExchange(), auth = new AuthStore(pg), logger = true, docs = false }) {
  const app = Fastify({
    logger,
    // Reached only through nginx on loopback, which sets X-Forwarded-*: the
    // client address for the login throttle, and https for the Secure cookie.
    // Loopback hops only, so an X-Forwarded-For the client wrote itself is
    // not taken as its address.
    trustProxy: 'loopback',
    // The pages poll every few seconds; one line per poll buries everything else.
    logController: new LogController({ disableRequestLogging: true }),
  });

  const bot = new BotClient(redis);
  app.decorate('pg', pg);
  app.decorate('redis', redis);
  app.decorate('bot', bot);
  app.decorate('prices', new PriceReader(redis, () => bot.tradedSymbols()));
  app.decorate('exchange', exchange);
  // Exchange customers and their wallets (lib/users.js, lib/wallets.js).
  app.decorate('users', new UserService(pg));
  app.decorate('wallets', new WalletService(pg));
  app.decorate('bankAccounts', new BankAccounts(pg));
  const hub = new ExchangeHub({ exchange, pg, log: app.log });
  app.decorate('exchangeHub', hub);
  app.addHook('onClose', async () => hub.close());

  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
  // The dashboard is a separate app (marketbot-web) and may be served from
  // another origin, so every method and header it sends has to pass preflight -
  // including PATCH (provider settings) and the x-marketbot-intent guard on
  // manual orders and provider mutations.
  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-marketbot-intent', 'Idempotency-Key'],
  });

  // Every failure is {"error": "..."}, the shape the dashboard reads.
  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err, url: req.url }, 'request failed');
    reply.code(status).send({ error: err.message });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: `${req.method} ${req.url} not found` }));

  app.get('/health', async () => ({ status: 'ok' }));

  // Readiness, for an operator rather than an uptime probe: whether each
  // dependency is reachable and whether the bot is publishing.
  app.get('/health/ready', async (req, reply) => {
    const checks = {};
    try {
      await pg.query('SELECT 1');
      checks.postgres = 'ok';
    } catch (err) {
      checks.postgres = err.message;
    }
    try {
      await redis.ping();
      checks.redis = 'ok';
    } catch (err) {
      checks.redis = err.message;
    }
    const cfg = checks.redis === 'ok' ? await bot.config().catch(() => null) : null;
    checks.bot = cfg ? `publishing (last ${cfg.published_at})` : 'not publishing';

    const kafka = exchange.status();
    checks.exchange = kafka.connected ? 'ok' : kafka.error || 'not connected';

    const ready = checks.postgres === 'ok' && checks.redis === 'ok';
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'degraded', checks });
  });

  if (docs) await app.register(docsRoutes);

  auth.log ??= app.log;
  app.decorate('auth', auth);
  await app.register(publicAuthRoutes({ auth }), { prefix: '/api/v1' });

  await app.register(
    async (api) => {
      // Before any route in this scope, the exchange WebSocket included: a hook
      // that answers stops the upgrade.
      api.addHook('onRequest', requireAdmin(auth));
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
      await api.register(userRoutes);
      await api.register(withdrawalRoutes);
    },
    { prefix: '/api/v1' },
  );

  return app;
}
