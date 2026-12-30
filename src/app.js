import { GuestOtp } from './customers/services/guestOtp.js';
import { CryptoPayouts } from './shared/services/cryptoPayouts.js';
import { PayoutClient } from './shared/infrastructure/hd-wallet/payoutClient.js';
import { Payments } from './shared/services/payments.js';
import { paymentWebhook } from './shared/infrastructure/payments/webhook.js';
import { CryptoFunding } from './shared/services/cryptoFunding.js';
import { WithdrawalValuation } from './shared/services/withdrawalLimits.js';
import { PriceReader } from './shared/infrastructure/prices.js';
import { healthRoutes } from './shared/http/health.js';
import { registerSharedServices } from './shared/register-services.js';
import backofficeModule from './backoffice/index.js';
import customersModule from './customers/index.js';
import { CustomerAuth } from './customers/services/auth.js';
import { FinancialRequests } from './shared/services/financialRequests.js';
import Fastify, { LogController } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';

import { docsRoutes } from './docs.js';
import { AuthStore } from './backoffice/services/auth.js';
import { NoExchange } from './shared/infrastructure/exchange.js';

/**
 * Builds the API server around already-connected clients, so tests can
 * pass in fakes and the entrypoint owns connection lifecycles.
 *
 * `exchange` is the Kafka bridge to marketbot-engine's exchange (shared/infrastructure/exchange.js);
 * without one, the market page's API answers 503 and everything else works.
 *
 * `auth` holds the dashboard's admins and sessions (backoffice/services/auth.js); every route
 * under /backoffice/v1 except sign-in and sign-out needs one of its sessions.
 *
 * `docs` serves the API reference at /docs (src/docs.js).
 *
 * @param {{ pg: import('pg').Pool, redis: import('ioredis').Redis, exchange?: object, auth?: object, logger?: object|boolean, docs?: boolean }} deps
 */
export async function buildApp({
  pg,
  redis,
  exchange = new NoExchange(),
  auth = new AuthStore(pg),
  logger = true,
  docs = false,
  financialRequests = new FinancialRequests(pg),
  customerAuth = new CustomerAuth(pg),
  jobs,
  paymentSettings = {},
  payments,
  cryptoSettings = {},
  cryptoFunding = new CryptoFunding(pg, cryptoSettings, {
    valuation: new WithdrawalValuation(new PriceReader(redis,async()=>null)),
  }),
}) {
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

  app.decorate('jobs', jobs ?? null);
  app.decorate('cryptoFunding', cryptoFunding);
  if (cryptoSettings.payouts && !jobs) {
    const payouts = new CryptoPayouts({ pg, funding: cryptoFunding,
      signer: new PayoutClient(cryptoSettings.payouts.socketPath), log: app.log });
    let running;
    const tick = () => {
      if (running) return;
      running = payouts.runOnce()
        .catch(() => app.log.error('crypto payout worker failed'))
        .finally(() => { running = null; });
    };
    const timer = setInterval(tick, 5000);
    timer.unref();
    app.addHook('onReady', async () => { tick(); });
    app.addHook('onClose', async () => { clearInterval(timer); await running; });
  }
  const { bot } = registerSharedServices(app, {
    pg,
    redis,
    exchange,
    financialRequests,
  });

  app.decorate('payments', payments ?? new Payments({ pg, jobs, wallets: app.wallets, ...paymentSettings, log: app.log }));
  if (!jobs) {
    let reconciliation;
    const paymentTimer = setInterval(() => {
      if (reconciliation || !paymentSettings.providers?.available().length) return;
      reconciliation = app.payments.reconcile(app.log)
        .catch(() => app.log.error('payment reconciliation failed'))
        .finally(() => { reconciliation = null; });
    }, 60000);
    paymentTimer.unref();
    app.addHook('onClose', async () => { clearInterval(paymentTimer); await reconciliation; });
  }
  await app.register(paymentWebhook, { prefix: '/v1', secret: paymentSettings.webhookSecret });

  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
  // The dashboard is a separate app (marketbot-web) and may be served from
  // another origin, so every method and header it sends has to pass preflight -
  // including PATCH (provider settings) and the x-marketbot-intent guard on
  // manual orders and provider mutations.
  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-marketbot-intent',
      'Idempotency-Key',
    ],
  });

  // Every failure is {"error": "..."}, the shape the dashboard reads.
  app.setErrorHandler((err, req, reply) => {
    const status =
      err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err, url: req.url }, 'request failed');
    reply.code(status).send({ error: err.message });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: `${req.method} ${req.url} not found` }),
  );

  await app.register(healthRoutes, { pg, redis, bot, exchange });

  if (docs) await app.register(docsRoutes);

  await app.register(backofficeModule, { prefix: '/backoffice/v1', auth, guestOtp: new GuestOtp(pg, customerAuth) });

  await app.register(customersModule, { prefix: '/v1', auth: customerAuth });
  return app;
}
