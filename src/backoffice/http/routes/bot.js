// Endpoints that need a live exchange call with the bot's credentials. They run
// inside the trading bot as jobs over Redis (marketbot/internal/botbridge) -
// signing requests for five exchanges is code that must not exist twice.

import { isUUID, NO_CACHE, parseIntParam } from '../../../shared/utils/format.js';

// Mirrors orderaudit.MaxLimit.
const ORDER_AUDIT_MAX_LIMIT = 200;

/** @param {import('fastify').FastifyInstance} app */
export default async function botRoutes(app) {
  const { bot } = app;

  // Health-checks every venue from the trading process itself, so the circuit
  // states shown are the ones the executor is actually gated by.
  app.get('/providers', async (req) => {
    return bot.call('providers.status', { symbol: req.query.symbol || 'BTC_IRT' }, { timeoutMs: 45_000 });
  });

  // Every recorded leg lined up against the live order on its exchange. Two
  // live lookups per execution, so it is refreshed on demand, never polled.
  app.get('/order-audit', async (req, reply) => {
    const q = req.query;
    const opts = {
      IncludeSimulated: q.include_simulated === 'true',
      IncludeUnplaced: q.include_unplaced === 'true',
    };

    if (q.limit !== undefined && q.limit !== '') {
      const n = parseIntParam(q.limit, { max: ORDER_AUDIT_MAX_LIMIT, fallback: null });
      if (n === null) {
        return reply.code(400).send({ error: `limit must be a number between 1 and ${ORDER_AUDIT_MAX_LIMIT}` });
      }
      opts.Limit = n;
    }
    if (q.execution_id) {
      if (!isUUID(q.execution_id)) return reply.code(400).send({ error: 'execution_id must be a UUID' });
      opts.ExecutionID = q.execution_id;
    }
    // Tolerances only decide what the page highlights, so a bad value falls
    // back to the bot's default rather than failing the request.
    const priceTol = Number.parseFloat(q.price_tolerance_pct);
    if (priceTol > 0) opts.PriceTolerancePct = priceTol;
    const qtyTol = Number.parseFloat(q.qty_tolerance_pct);
    if (qtyTol > 0) opts.QtyTolerancePct = qtyTol;

    const report = await bot.call('order_audit', opts, { timeoutMs: 110_000 });
    reply.header('cache-control', NO_CACHE);
    return report;
  });

  // Every real trade walked chronologically against the first startup balance,
  // with legs the bot never saw settle re-checked on their exchange.
  app.get('/arbitrage-executions/trade-report', async (req, reply) => {
    const limit = parseIntParam(req.query.limit, { max: 2000, fallback: 0 });
    const report = await bot.call('trade_report', { limit }, { timeoutMs: 110_000 });
    reply.header('cache-control', NO_CACHE);
    return report;
  });

  // Kept for compatibility: the Go endpoint never placed an order either - it
  // only confirmed the provider exists and echoed the request.
  app.post('/test-order', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'request body must be a JSON object' });
    }
    const cfg = await bot.requireConfig();
    if (!cfg.providers?.some((p) => p.code === body.provider)) {
      return reply.code(404).send({ error: 'provider not found' });
    }
    return {
      message: 'Order simulation triggered - check logs',
      order: {
        provider: body.provider ?? '',
        symbol: body.symbol ?? '',
        side: body.side ?? '',
        price: Number(body.price) || 0,
        amount: Number(body.amount) || 0,
      },
    };
  });
}
