import { loadPaymentSettings } from './shared/infrastructure/payments/providers.js';
import { loadCryptoSettings } from './shared/infrastructure/blockchain/verifier.js';
import { CustomerAuth } from './customers/services/auth.js';
import { createSms } from './customers/infrastructure/sms.js';
import { createSignupEmail } from './customers/infrastructure/signup-email.js';
import { buildApp } from './app.js';
import { config } from './config.js';
import { AuthStore } from './backoffice/services/auth.js';
import { createPool } from './shared/infrastructure/db.js';
import { ExchangeBridge } from './shared/infrastructure/exchange.js';
import { createRedis } from './shared/infrastructure/redis.js';

const pg = createPool(config.db);
const redis = createRedis(config.redis);

// Created unstarted and given the app's logger once there is one. It connects
// in the background and never blocks startup.
const exchange = new ExchangeBridge({
  brokers: config.kafka.brokers,
  clientId: config.kafka.clientId,
});

const auth = new AuthStore(pg, config.auth);

const smsSettings = {
  provider: process.env.SMS_PROVIDER || 'kavenegar',
  kavenegarApiKey: process.env.KAVENEGAR_API_KEY,
  kavenegarTemplate: process.env.KAVENEGAR_OTP_TEMPLATE,
  kavenegarWithdrawalTemplate: process.env.KAVENEGAR_WITHDRAWAL_OTP_TEMPLATE,
  smsirApiKey: process.env.SMSIR_API_KEY,
  smsirTemplateId: process.env.SMSIR_OTP_TEMPLATE_ID,
  smsirWithdrawalTemplateId: process.env.SMSIR_WITHDRAWAL_OTP_TEMPLATE_ID,
  smsirParameterName: process.env.SMSIR_OTP_PARAMETER,
};
const smsDependencies = { production: process.env.NODE_ENV === 'production', log: console };
const customerSms = createSms(smsSettings, smsDependencies);
const withdrawalSms = createSms(smsSettings, { ...smsDependencies, purpose: 'withdrawal' });
const customerAuth = new CustomerAuth(pg, {
  secret: process.env.CUSTOMER_AUTH_SECRET,
  sms: customerSms,
  withdrawalSms,
  email: createSignupEmail({ url: process.env.CUSTOMER_EMAIL_OTP_URL, token: process.env.CUSTOMER_EMAIL_OTP_TOKEN }),
});
const app = await buildApp({
  customerAuth,
  paymentSettings: loadPaymentSettings(),
  cryptoSettings: loadCryptoSettings(),
  pg,
  redis,
  exchange,
  auth,
  logger: { level: config.logLevel },
  docs: config.docs,
});
exchange.log = app.log.child({ module: 'exchange' });
exchange.start();

// Tables and the first admin up front, so a missing ADMIN_* shows in the log at
// deploy time. Not fatal: the first sign-in retries it.
auth.log = app.log.child({ module: 'auth' });
auth
  .ready()
  .then(() => auth.listAdmins())
  .then((admins) => {
    if (!admins.length)
      app.log.warn(
        'no dashboard admins yet - set ADMIN_USERNAME and ADMIN_PASSWORD, or run `node src/admin.js set-password <username>`',
      );
  })
  .catch((err) =>
    app.log.error(
      { err: { message: err.message } },
      'could not prepare dashboard admin tables',
    ),
  );

// A lost connection is logged, never fatal: the dashboard shows the error from the
// failing request, and both clients reconnect on their own.
pg.on('error', (err) => app.log.error({ err }, 'postgres pool error'));
// Message only for Redis: ioredis attaches the failed command to the error, and
// for an auth failure that command's args are the password in plain text.
redis.on('error', (err) =>
  app.log.error(
    { err: { message: err.message, code: err.code } },
    'redis error',
  ),
);

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await Promise.allSettled([exchange.close(), pg.end(), redis.quit()]);
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`api: http://localhost:${config.port}/backoffice/v1`);
  if (config.docs)
    app.log.info(`api reference: http://localhost:${config.port}/docs`);
} catch (err) {
  app.log.error({ err }, 'failed to start');
  process.exit(1);
}
