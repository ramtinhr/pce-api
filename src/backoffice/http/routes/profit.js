// Profit: the executor's recorded figure, and the balance-verified one.

import { reportingDb } from '../../../shared/infrastructure/db.js';
import { dateAsGoTime, isUUID, NO_CACHE, parseIntParam, rfc3339 } from '../../../shared/utils/format.js';
import {
  dailyProfitFromRows,
  diffGroups,
  executionDiff,
  groupTotals,
  latestGroupId,
  loadPrePostRows,
  verifiedTradesFromRows,
} from '../../services/snapshots.js';
import * as models from '../../services/models.js';

const PLACED = "(COALESCE(buy_order_id, '') <> '' OR COALESCE(sell_order_id, '') <> '')";

// How much of a trade's own size may move on the base axis before the trade is
// judged not to have round-tripped. A completed arbitrage leaves a sliver; a
// window that caught one leg moves the whole traded size.
const UNMATCHED_LEG_FRACTION = 0.25;

function windowSince(query) {
  const days = parseIntParam(query.days, { max: 90, fallback: 14 });
  return { days, since: new Date(Date.now() - days * 24 * 3600 * 1000) };
}

/** @param {import('fastify').FastifyInstance} app */
export default async function profitRoutes(app) {
  const { bot } = app;
  const pg = reportingDb(app.pg);

  // The executor's own ExpectedProfit per day, real and simulated apart.
  app.get('/profit/daily', async (req, reply) => {
    const { since } = windowSince(req.query);

    const perDay = (status, simulated) =>
      pg.query(
        `SELECT DATE(created_at) AS day, COALESCE(SUM(expected_profit), 0) AS profit, COUNT(*) AS trades
         FROM arbitrage_executions
         WHERE status = $1 AND simulated = $2 AND created_at >= $3
         GROUP BY DATE(created_at) ORDER BY day DESC`,
        [status, simulated, since],
      );

    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);

    const [real, sim, today] = await Promise.all([
      perDay('completed', false),
      perDay('simulated', true),
      pg.query(
        `SELECT COALESCE(SUM(expected_profit), 0) AS profit, COUNT(*) AS trades
         FROM arbitrage_executions WHERE status = 'completed' AND simulated = false AND created_at >= $1`,
        [startOfToday],
      ),
    ]);

    const shape = (r) => ({ date: dateAsGoTime(r.day), profit_irt: r.profit, trades: r.trades });
    reply.header('cache-control', NO_CACHE);
    return {
      real_daily: real.rows.map(shape),
      simulated_daily: sim.rows.map(shape),
      today_profit_irt: today.rows[0].profit,
      today_trades: today.rows[0].trades,
    };
  });

  // Profit measured from balances read back from the exchanges - the pre/post
  // snapshot diff around each trade - rather than the executor's prediction.
  app.get('/profit/daily-verified', async (req, reply) => {
    const { days, since } = windowSince(req.query);

    const [snapshotRows, priceRows, placedRows] = await Promise.all([
      loadPrePostRows(pg, since),
      // Each day's average executed sell price: the price we traded at, never
      // today's rate, so a market swing can't rewrite an old day as profit.
      pg.query(
        `SELECT DATE(created_at) AS day, AVG(sell_price) AS price FROM arbitrage_executions
         WHERE simulated = false AND sell_price > 0 AND created_at >= $1 AND ${PLACED}
         GROUP BY DATE(created_at)`,
        [since],
      ),
      pg.query(`SELECT COUNT(*) AS n FROM arbitrage_executions WHERE simulated = false AND created_at >= $1 AND ${PLACED}`, [since]),
    ]);

    const prices = new Map(priceRows.rows.map((r) => [r.day, r.price]));
    const totals = {
      usdt: 0,
      irt: 0,
      net_usdt: 0,
      net_irt: 0,
      trades: 0,
      excluded_trades: 0,
      days_valued: 0,
      days_unvalued: 0,
      placed_trades: 0,
      unmeasured_trades: 0,
      round_trip_trades: 0,
      round_trip_net_irt: 0,
      unmatched_trades: 0,
      unmatched_net_irt: 0,
    };

    const daily = dailyProfitFromRows(snapshotRows).map((r) => {
      const row = { ...r, valuation_price: prices.get(r.date) ?? 0, net_usdt: 0, net_irt: 0, valued: false };
      // Both axes or neither: the sell leg is sized so IRT nets to zero and the
      // profit lands in unsold base asset, so either column alone misleads.
      if (row.valuation_price > 0) {
        row.net_usdt = r.usdt + r.irt / row.valuation_price;
        row.net_irt = r.irt + r.usdt * row.valuation_price;
        row.valued = true;
        totals.net_usdt += row.net_usdt;
        totals.net_irt += row.net_irt;
        totals.days_valued++;
      } else {
        totals.days_unvalued++;
      }
      totals.usdt += r.usdt;
      totals.irt += r.irt;
      totals.trades += r.trades;
      totals.excluded_trades += r.excluded_trades;
      return row;
    });

    const placed = placedRows.rows[0].n;
    totals.placed_trades = placed;
    const unmeasured = placed - totals.trades - totals.excluded_trades;
    if (unmeasured > 0) totals.unmeasured_trades = unmeasured;

    // Each measured movement valued at its own trade's price and judged against
    // the size that trade actually moved.
    const measured = verifiedTradesFromRows(snapshotRows);
    const trades = [];
    if (measured.length > 0) {
      const { rows: execs } = await pg.query('SELECT * FROM arbitrage_executions WHERE id = ANY($1::uuid[])', [
        measured.map((m) => m.execution_id),
      ]);
      const byId = new Map(execs.map((e) => [e.id, e]));
      for (const m of measured) {
        const e = byId.get(m.execution_id);
        if (!e) continue;
        const price = e.sell_price > 0 ? e.sell_price : e.buy_price;
        const row = {
          ...m,
          buy_provider: e.buy_provider,
          sell_provider: e.sell_provider,
          status: e.status,
          price,
          net_irt: price > 0 ? m.irt + m.usdt * price : 0,
          unmatched: e.amount > 0 && Math.abs(m.usdt) > e.amount * UNMATCHED_LEG_FRACTION,
        };
        // Round trips are profit; position-moving trades are what a conversion
        // cost, and adding the two makes an open position look like earnings.
        if (row.reliable) {
          if (row.unmatched) {
            totals.unmatched_trades++;
            totals.unmatched_net_irt += row.net_irt;
          } else {
            totals.round_trip_trades++;
            totals.round_trip_net_irt += row.net_irt;
          }
        }
        trades.push(row);
      }
    }

    reply.header('cache-control', NO_CACHE);
    return { daily, totals, trades, window: { days, since: rfc3339(since) } };
  });

  // --- Balance snapshots ---

  app.get('/balance-snapshots', async (req, reply) => {
    const limit = parseIntParam(req.query.limit, { max: 200, fallback: 50 });
    const params = [];
    const clauses = [];
    if (req.query.reason) {
      params.push(req.query.reason);
      clauses.push(`reason = $${params.length}`);
    }
    if (req.query.execution_id) {
      params.push(req.query.execution_id);
      clauses.push(`execution_id::text = $${params.length}`);
    }
    const filter = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const { rows } = await pg.query(
      `SELECT * FROM balance_snapshots WHERE group_id IN (SELECT DISTINCT group_id FROM balance_snapshots ${filter})`,
      params,
    );

    const byGroup = new Map();
    for (const r of rows) {
      let item = byGroup.get(r.group_id);
      if (!item) {
        item = {
          group_id: r.group_id,
          reason: r.reason,
          ...(r.execution_id ? { execution_id: r.execution_id } : {}),
          created_at: r.created_at,
          totals: {},
        };
        byGroup.set(r.group_id, item);
      }
      item.totals[r.asset] = (item.totals[r.asset] ?? 0) + r.total;
    }

    const snapshots = [...byGroup.values()].sort((a, b) => b.created_at - a.created_at).slice(0, limit);
    reply.header('cache-control', NO_CACHE);
    return { snapshots, count: snapshots.length };
  });

  // Diffs two groups: `from`/`to` take a group UUID, a reason, or "latest".
  app.get('/balance-snapshots/profit', async (req, reply) => {
    const resolve = (value) => (isUUID(value) ? value : latestGroupId(pg, value === 'latest' ? '' : value));
    const fromId = await resolve(req.query.from || 'startup');
    const toId = await resolve(req.query.to || 'latest');

    const report = await diffGroups(pg, fromId, toId, await bot.tradedSymbols());
    reply.header('cache-control', NO_CACHE);
    return report;
  });

  app.get('/balance-snapshots/:group_id', async (req, reply) => {
    const groupId = req.params.group_id;
    if (!isUUID(groupId)) return reply.code(400).send({ error: 'invalid group_id' });

    const { totals, rows } = await groupTotals(pg, groupId);
    reply.header('cache-control', NO_CACHE);
    return { group_id: groupId, rows: rows.map(models.balanceSnapshot), totals };
  });

  // Did this one trade leave more on the books: its pre/post snapshot diff.
  app.get('/arbitrage-executions/:id/balance-impact', async (req, reply) => {
    if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid execution id' });

    const report = await executionDiff(pg, req.params.id, await bot.tradedSymbols());
    reply.header('cache-control', NO_CACHE);
    return report;
  });
}
