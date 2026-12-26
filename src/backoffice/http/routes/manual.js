// Manual trading: an operator's own orders, routed and placed by the trading
// bot (marketbot/internal/arbitrage.ManualDesk) over the job queue. This service
// still holds no exchange credentials - it validates, forwards, and reads the
// resulting manual_orders / manual_order_legs rows back from Postgres.

import { reportingDb } from '../../../shared/infrastructure/db.js';
import { isUUID, NO_CACHE, parseIntParam } from '../../../shared/utils/format.js';
import { INTENT_HEADER, INTENT_VALUE, normalizeManualRequest, orderDetail, orderSummary } from '../../services/manualOrders.js';

const STATUSES = new Set(['placing', 'open', 'filled', 'partial', 'cancelled', 'failed', 'simulated', 'refused']);

// Placement reads every selected venue's balance live and then places each leg,
// each call under the bot's own 20s timeout - so this is a ceiling, not a guess.
const QUOTE_TIMEOUT_MS = 30_000;
const PLACE_TIMEOUT_MS = 110_000;
const CANCEL_TIMEOUT_MS = 60_000;

function unavailable(reply, cfg) {
  if (!cfg.manual_orders?.available) {
    reply.code(503).send({ error: 'the running bot build has no manual order desk - deploy a marketbot with manual orders' });
    return true;
  }
  return false;
}

function requireIntent(req, reply) {
  if (req.headers[INTENT_HEADER] !== INTENT_VALUE) {
    reply.code(403).send({ error: `missing ${INTENT_HEADER} header - orders are only placed from the manual trade page` });
    return false;
  }
  return true;
}

// The tables come from `marketbot migrate`; say so rather than a raw pg error.
async function query(pg, sql, params) {
  try {
    return await pg.query(sql, params);
  } catch (err) {
    if (err.code === '42P01') {
      const e = new Error('manual order tables do not exist yet - run `marketbot migrate`');
      e.statusCode = 503;
      throw e;
    }
    throw err;
  }
}

/** @param {import('fastify').FastifyInstance} app */
export default async function manualRoutes(app) {
  const { bot } = app;
  const pg = reportingDb(app.pg);

  // What the page needs to draw the form - all from the bot, never restated.
  app.get('/manual-orders/config', async (req, reply) => {
    const cfg = await bot.requireConfig();
    reply.header('cache-control', NO_CACHE);
    return {
      available: Boolean(cfg.manual_orders?.available),
      enabled: Boolean(cfg.manual_orders?.enabled),
      max_notional_toman: cfg.manual_orders?.max_notional_toman ?? null,
      simulate_orders: Boolean(cfg.simulate_orders),
      traded_symbols: cfg.traded_symbols ?? [],
      providers: cfg.providers ?? [],
      fees: cfg.fees ?? {},
      default_fee_pct: cfg.default_fee_pct,
      order_limits: cfg.order_limits ?? {},
    };
  });

  app.post('/manual-orders/quote', async (req, reply) => {
    const cfg = await bot.requireConfig();
    if (unavailable(reply, cfg)) return reply;
    const { value, error } = normalizeManualRequest(req.body, cfg);
    if (error) return reply.code(400).send({ error });

    reply.header('cache-control', NO_CACHE);
    return bot.call('manual_order.quote', value, { timeoutMs: QUOTE_TIMEOUT_MS });
  });

  app.post('/manual-orders', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const cfg = await bot.requireConfig();
    if (unavailable(reply, cfg)) return reply;
    if (!cfg.manual_orders.enabled) {
      return reply.code(403).send({ error: 'manual orders are disabled on the bot (MANUAL_ORDERS_ENABLED)' });
    }
    const { value, error } = normalizeManualRequest(req.body, cfg, { place: true });
    if (error) return reply.code(400).send({ error });

    req.log.info({ manual_order: value }, 'manual order submitted');
    let result;
    try {
      result = await bot.call('manual_order.place', value, { timeoutMs: PLACE_TIMEOUT_MS });
    } catch (err) {
      // A refusal is a 4xx, which the error handler does not log - and it is
      // exactly what an operator comes here to find.
      req.log.warn({ client_request_id: value.client_request_id, status: err.statusCode, error: err.message }, 'manual order refused');
      throw err;
    }
    req.log.info({ client_request_id: value.client_request_id, order_id: result?.order?.id, status: result?.order?.status }, 'manual order placed');
    return reply.code(201).send(result);
  });

  app.post('/manual-orders/:id/cancel', async (req, reply) => {
    if (!requireIntent(req, reply)) return reply;
    const { id } = req.params;
    if (!isUUID(id)) return reply.code(400).send({ error: 'order id must be a UUID' });
    const legId = req.body?.leg_id;
    if (legId !== undefined && legId !== null && legId !== '' && !isUUID(legId)) {
      return reply.code(400).send({ error: 'leg_id must be a UUID' });
    }
    const cfg = await bot.requireConfig();
    if (unavailable(reply, cfg)) return reply;

    req.log.info({ order_id: id, leg_id: legId || null }, 'manual order cancel requested');
    return bot.call('manual_order.cancel', { order_id: id, leg_id: legId || '' }, { timeoutMs: CANCEL_TIMEOUT_MS });
  });

  app.get('/manual-orders', async (req, reply) => {
    const requestedPage = parseIntParam(req.query.page, { fallback: 1 });
    const pageSize = parseIntParam(req.query.page_size ?? req.query.limit, { max: 200, fallback: 50 });
    const status = req.query.status;
    if (status && !STATUSES.has(status)) return reply.code(400).send({ error: `unknown status ${status}` });

    const where = status ? 'WHERE status = $1' : '';
    const params = status ? [status] : [];
    const { rows: [summary] } = await query(pg, `SELECT count(*) AS total FROM manual_orders ${where}`, params);
    const total = Number(summary.total);
    const totalPages = Math.ceil(total / pageSize);
    const page = Math.min(requestedPage, Math.max(1, totalPages));
    const { rows } = total ? await query(
      pg,
      `SELECT * FROM manual_orders ${where} ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    ) : { rows: [] };
    const ids = rows.map((r) => r.id);
    const legs = ids.length
      ? (await query(pg, 'SELECT * FROM manual_order_legs WHERE manual_order_id = ANY($1::uuid[]) ORDER BY provider', [ids])).rows
      : [];

    const byOrder = new Map(ids.map((id) => [id, []]));
    for (const leg of legs) byOrder.get(leg.manual_order_id)?.push(leg);

    reply.header('cache-control', NO_CACHE);
    return {
      orders: rows.map((r) => ({ ...orderSummary(r), legs: byOrder.get(r.id) ?? [] })),
      count: rows.length, page, page_size: pageSize, total, total_pages: totalPages,
    };
  });

  app.get('/manual-orders/:id', async (req, reply) => {
    const { id } = req.params;
    if (!isUUID(id)) return reply.code(400).send({ error: 'order id must be a UUID' });
    const { rows } = await query(pg, 'SELECT * FROM manual_orders WHERE id = $1', [id]);
    if (!rows.length) return reply.code(404).send({ error: 'manual order not found' });
    const legs = await query(pg, 'SELECT * FROM manual_order_legs WHERE manual_order_id = $1 ORDER BY provider', [id]);
    reply.header('cache-control', NO_CACHE);
    return { order: orderDetail(rows[0]), legs: legs.rows };
  });
}
