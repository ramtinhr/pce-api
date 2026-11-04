// What the bot recorded in Postgres: executions, the orders it is still
// chasing, provider incidents, the raw order request log, and the ledger.

import { reportingDb, Where } from '../../../shared/infrastructure/db.js';
import { goLocalTimestamp, NO_CACHE, parseGoBool, parseIntParam } from '../../../shared/utils/format.js';
import * as models from '../../services/models.js';
import { reconcile } from '../../services/reconciliation.js';

/** @param {import('fastify').FastifyInstance} app */
export default async function recordRoutes(app) {
  const { redis } = app;
  const pg = reportingDb(app.pg);

  app.get('/orders', async (req, reply) => {
    const limit = parseIntParam(req.query.limit, { max: 500, fallback: 50 });
    const where = new Where();
    if (req.query.status) where.add('status = ?', req.query.status);
    if (req.query.symbol) where.add('symbol = ?', req.query.symbol);

    const { rows } = await pg.query(
      `SELECT * FROM arbitrage_executions ${where.sql} ORDER BY created_at DESC LIMIT ${where.bind(limit)}`,
      where.params,
    );
    reply.header('cache-control', NO_CACHE);
    return { orders: rows.map(models.execution), count: rows.length };
  });

  // Orders placed but never seen to settle - what the bot's resolver is still
  // chasing ("watching") and what it gave up on ("abandoned").
  app.get('/unresolved-orders', async (req, reply) => {
    const limit = parseIntParam(req.query.limit, { max: 500, fallback: 100 });
    const where = new Where();
    if (req.query.status) where.add('status = ?', req.query.status);

    const [orders, totals] = await Promise.all([
      pg.query(`SELECT * FROM unresolved_orders ${where.sql} ORDER BY created_at DESC LIMIT ${where.bind(limit)}`, where.params),
      pg.query('SELECT status, COUNT(*) AS count FROM unresolved_orders GROUP BY status'),
    ]);
    reply.header('cache-control', NO_CACHE);
    return { orders: orders.rows.map(models.unresolvedOrder), count: orders.rows.length, totals: totals.rows };
  });

  // Circuit breaker transitions: why and when each provider went offline.
  app.get('/providers/health-events', async (req, reply) => {
    const limit = parseIntParam(req.query.limit, { max: 500, fallback: 50 });
    const where = new Where();
    if (req.query.provider) where.add('provider_code = ?', req.query.provider);

    const { rows } = await pg.query(
      `SELECT * FROM provider_health_events ${where.sql} ORDER BY created_at DESC LIMIT ${where.bind(limit)}`,
      where.params,
    );
    reply.header('cache-control', NO_CACHE);
    return { events: rows, count: rows.length };
  });

  // The provider filter's options: every active venue, plus any venue that
  // has logs - a deactivated one's history is still worth filtering to.
  app.get('/request-logs/providers', async (req, reply) => {
    const [{ rows: active }, { rows: logged }] = await Promise.all([
      pg.query('SELECT code FROM providers WHERE is_active'),
      // Distinct values by skipping through the provider index: a plain
      // DISTINCT reads every row of a table that only grows.
      pg.query(`
        WITH RECURSIVE p AS (
          (SELECT provider FROM provider_request_logs ORDER BY provider LIMIT 1)
          UNION ALL
          SELECT (SELECT provider FROM provider_request_logs WHERE provider > p.provider ORDER BY provider LIMIT 1)
            FROM p WHERE p.provider IS NOT NULL
        )
        SELECT provider FROM p WHERE provider IS NOT NULL`),
    ]);
    const activeCodes = new Set(active.map((r) => String(r.code).toLowerCase()));
    const codes = new Set([...activeCodes, ...logged.map((r) => String(r.provider).toLowerCase())]);

    reply.header('cache-control', NO_CACHE);
    return {
      providers: [...codes].sort().map((code) => ({ code, active: activeCodes.has(code) })),
    };
  });

  // Full request/response of every order call sent to an exchange.
  app.get('/request-logs', async (req, reply) => {
    const page = parseIntParam(req.query.page, { fallback: 1 });
    const pageSize = parseIntParam(req.query.page_size, { max: 200, fallback: 25 });

    const where = new Where();
    if (req.query.provider) where.add('provider = ?', req.query.provider);
    if (req.query.operation) where.add('operation = ?', req.query.operation);
    if (req.query.symbol) where.add('symbol = ?', req.query.symbol);
    if (req.query.success) {
      const success = parseGoBool(req.query.success);
      if (success !== null) where.add('success = ?', success);
    }
    if (req.query.order_id) where.add('order_id = ?', req.query.order_id);

    const { rows: countRows } = await pg.query(`SELECT COUNT(*) AS total FROM provider_request_logs ${where.sql}`, where.params);
    const total = countRows[0].total;

    const params = [...where.params, pageSize, (page - 1) * pageSize];
    const { rows } = await pg.query(
      `SELECT * FROM provider_request_logs ${where.sql}
       ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    reply.header('cache-control', NO_CACHE);
    return {
      logs: rows.map(models.requestLog),
      page,
      page_size: pageSize,
      total,
      total_pages: Math.ceil(total / pageSize),
    };
  });

  // Ledger balance per (provider, asset) next to the live exchange balance.
  app.get('/reconciliation', async (req, reply) => {
    const accounts = await reconcile(pg, redis);
    reply.header('cache-control', NO_CACHE);
    return { accounts, timestamp: goLocalTimestamp() };
  });
}
