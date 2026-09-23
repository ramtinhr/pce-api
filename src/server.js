import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool } from './lib/db.js';
import { ExchangeBridge } from './lib/exchange.js';
import { createRedis } from './lib/redis.js';

const pg = createPool(config.db);
const redis = createRedis(config.redis);

// Created unstarted and given the app's logger once there is one. It connects
// in the background and never blocks startup.
const exchange = new ExchangeBridge({ brokers: config.kafka.brokers, clientId: config.kafka.clientId });

const app = await buildApp({ pg, redis, exchange, logger: { level: config.logLevel } });
exchange.log = app.log.child({ module: 'exchange' });
exchange.start();

// A lost connection is logged, never fatal: the pages show the error from the
// failing request, and both clients reconnect on their own.
pg.on('error', (err) => app.log.error({ err }, 'postgres pool error'));
// Message only for Redis: ioredis attaches the failed command to the error, and
// for an auth failure that command's args are the password in plain text.
redis.on('error', (err) => app.log.error({ err: { message: err.message, code: err.code } }, 'redis error'));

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
  app.log.info(`dashboard: http://localhost:${config.port}/dashboard`);
} catch (err) {
  app.log.error({ err }, 'failed to start');
  process.exit(1);
}
