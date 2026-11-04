export async function healthRoutes(app, { pg, redis, bot, exchange }) {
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
    const cfg =
      checks.redis === 'ok' ? await bot.config().catch(() => null) : null;
    checks.bot = cfg
      ? `publishing (last ${cfg.published_at})`
      : 'not publishing';

    const kafka = exchange.status();
    checks.exchange = kafka.connected ? 'ok' : kafka.error || 'not connected';

    const ready = checks.postgres === 'ok' && checks.redis === 'ok';
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ok' : 'degraded', checks });
  });
}
