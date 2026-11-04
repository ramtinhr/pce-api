// Opportunity projections: what each detected spread was worth at a size the
// bot did not trade (marketbot/internal/arbitrage/projection.go). Pure reads -
// a row is a snapshot of a market that no longer exists, and re-deriving it
// against today's book would quietly rewrite history.

import { freeBalanceOf, readBalanceEntries } from '../../services/balances.js';
import { reportingDb, Where } from '../../../shared/infrastructure/db.js';
import { csvRow, goFloat, NO_CACHE, parseGoBool, parseIntParam, rfc3339 } from '../../../shared/utils/format.js';
import { analyzeRow, creditLookup, matchesReason, REASONS, summarize, topupPlan, walletNeeds } from '../../services/missed.js';
import * as models from '../../services/models.js';

// ORDER BY comes from this whitelist, never the raw query value.
const SORT_COLUMNS = new Set([
  'detected_at',
  'net_profit',
  'net_profit_pct',
  'projected_amount',
  'max_amount',
  'scored_profit_pct',
  'deployed',
  'buy_provider',
  'sell_provider',
  'outcome',
]);

const EXPORT_LIMIT = 20000;
// The missed-opportunity view judges and totals rows in memory; past this many
// it says it was truncated rather than quietly totalling a subset.
const MISSED_LIMIT = 50000;
const MISSED_SORTS = {
  detected_at: (r) => r.detected_at,
  net: (r) => r.net,
  gross: (r) => r.gross,
  target_qty: (r) => r.target_qty ?? -1,
};

class BadRequest extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

// A bare date, a minute-precision local-less timestamp, or full RFC3339.
function parseTimeParam(raw) {
  const v = String(raw ?? '').trim();
  if (v === '') return null;
  let iso = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) iso = `${v}T00:00:00Z`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) iso = `${v}:00Z`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v)) iso = v;
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(t)) throw new BadRequest(`"${v}" is not a date (2006-01-02) or RFC3339 timestamp`);
  return new Date(t);
}

/** Every supported filter, shared by list, summary and export so they agree. */
function projectionFilters(q) {
  const where = new Where();
  for (const col of ['symbol', 'buy_provider', 'sell_provider', 'outcome', 'limited_by']) {
    if (q[col]) where.add(`${col} = ?`, q[col]);
  }
  for (const col of ['simulated', 'placeable']) {
    if (q[col]) {
      const b = parseGoBool(q[col]);
      if (b === null) throw new BadRequest(`${col} must be true or false`);
      where.add(`${col} = ?`, b);
    }
  }
  // A route in either direction: "everything touching bitpin".
  if (q.provider) where.add('buy_provider = ? OR sell_provider = ?', q.provider, q.provider);

  for (const [param, clause] of [
    ['min_net_profit', 'net_profit >= ?'],
    ['max_net_profit', 'net_profit <= ?'],
    ['min_net_profit_pct', 'net_profit_pct >= ?'],
    ['max_net_profit_pct', 'net_profit_pct <= ?'],
    ['min_amount', 'projected_amount >= ?'],
    ['max_amount_filter', 'projected_amount <= ?'],
  ]) {
    if (q[param] === undefined || q[param] === '') continue;
    const n = Number(q[param]);
    if (!Number.isFinite(n)) throw new BadRequest(`${param} must be a number`);
    where.add(clause, n);
  }

  try {
    const from = parseTimeParam(q.from);
    if (from) where.add('detected_at >= ?', from);
  } catch (err) {
    throw new BadRequest(`from: ${err.message}`);
  }
  try {
    let to = parseTimeParam(q.to);
    if (to) {
      // A bare date means the whole of that day.
      if (String(q.to).trim().length === 10) to = new Date(to.getTime() + 24 * 3600 * 1000);
      where.add('detected_at < ?', to);
    }
  } catch (err) {
    throw new BadRequest(`to: ${err.message}`);
  }
  return where;
}

// The best-price figures in SQL, mirroring lib/projection.js so a total agrees
// with the rows it was summed from. Restricted to rows where both venues
// published a top-level size: an unsized level is "depth unknown".
const KNOWN = 'top_ask > 0 AND top_bid > 0 AND top_ask_size > 0 AND top_bid_size > 0';
const FRACTION = 'CASE WHEN projected_fraction > 0 AND projected_fraction <= 1 THEN projected_fraction ELSE 0.70 END';
const MATCHED = `CASE WHEN ${KNOWN} THEN LEAST(top_ask_size, top_bid_size) ELSE 0 END`;
const QTY = `CASE WHEN ${KNOWN} THEN LEAST(top_ask_size, top_bid_size) * ${FRACTION} ELSE 0 END`;
// NULL, not zero, on an unsized row, so averages are over rows that measured something.
const QTY_NULL = `CASE WHEN ${KNOWN} THEN LEAST(top_ask_size, top_bid_size) * ${FRACTION} END`;
const EDGE = '(top_bid * (1 - sell_fee_pct / 100) - top_ask * (1 + buy_fee_pct / 100))';
const NET = `(${QTY}) * ${EDGE}`;
const NET_NULL = `(${QTY_NULL}) * ${EDGE}`;
const NET_PCT = `CASE WHEN ${KNOWN} THEN ${EDGE} / top_ask * 100 END`;
const FEES = `(${QTY}) * (top_ask * buy_fee_pct / 100 + top_bid * sell_fee_pct / 100)`;
const DEPLOYED = `(${QTY}) * top_ask`;
const PLACEABLE = `CASE WHEN ${KNOWN} AND placeable AND projected_amount > 0 AND (${QTY}) >= projected_amount THEN 1 ELSE 0 END`;

// Prefilter for lib/missed.js, which has the final say: profitable at the
// best-price size with a wallet (known, so not -1) short of it, or refused, or
// its execution failed. Unqualified columns are the projection's; `e` is the
// joined execution.
// `fraction` is SQL for the share of the matched quantity to size at.
const missedClause = (fraction) => {
  const target = `LEAST(top_ask_size, top_bid_size) * ${fraction}`;
  return `(
  (${KNOWN} AND ${EDGE} > 0 AND (
    (buy_balance_max_amount >= 0 AND buy_balance_max_amount < ${target})
    OR (sell_balance_max_amount >= 0 AND sell_balance_max_amount < ${target})))
  OR outcome NOT IN ('executed', 'skipped_not_best')
  OR e.status = 'failed')`;
};

const STATS_SELECT = `
  COUNT(*) AS count,
  COALESCE(SUM(net_profit), 0) AS total_net_profit,
  COALESCE(AVG(net_profit), 0) AS avg_net_profit,
  COALESCE(MAX(net_profit), 0) AS max_net_profit,
  COALESCE(AVG(net_profit_pct), 0) AS avg_net_profit_pct,
  COALESCE(MAX(net_profit_pct), 0) AS max_net_profit_pct,
  COALESCE(SUM(projected_amount), 0) AS total_projected_qty,
  COALESCE(AVG(projected_amount), 0) AS avg_projected_qty,
  COALESCE(AVG(max_amount), 0) AS avg_max_amount,
  COALESCE(SUM(deployed), 0) AS total_deployed,
  COALESCE(SUM(buy_fee + sell_fee), 0) AS total_fees,
  COALESCE(SUM(slippage_cost), 0) AS total_slippage,
  COALESCE(SUM(CASE WHEN outcome = 'executed' THEN 1 ELSE 0 END), 0)::bigint AS executed_count,
  COALESCE(SUM(CASE WHEN placeable THEN 1 ELSE 0 END), 0)::bigint AS placeable_count,
  COALESCE(SUM(traded_amount), 0) AS total_traded_qty,
  COALESCE(SUM(${NET}), 0) AS best_price_net,
  COALESCE(SUM(${QTY}), 0) AS best_price_qty,
  COALESCE(SUM(CASE WHEN ${KNOWN} THEN 1 ELSE 0 END), 0)::bigint AS best_price_rows,
  COALESCE(SUM(${MATCHED}), 0) AS best_price_matched_qty,
  COALESCE(AVG(${QTY_NULL}), 0) AS best_price_avg_qty,
  COALESCE(AVG(CASE WHEN ${KNOWN} THEN LEAST(top_ask_size, top_bid_size) END), 0) AS best_price_avg_matched_qty,
  COALESCE(AVG(${NET_NULL}), 0) AS best_price_avg_net,
  COALESCE(MAX(${NET_NULL}), 0) AS best_price_max_net,
  COALESCE(AVG(${NET_PCT}), 0) AS best_price_avg_net_pct,
  COALESCE(MAX(${NET_PCT}), 0) AS best_price_max_net_pct,
  COALESCE(SUM(${FEES}), 0) AS best_price_fees,
  COALESCE(SUM(${DEPLOYED}), 0) AS best_price_deployed,
  COALESCE(SUM(${PLACEABLE}), 0)::bigint AS best_price_placeable_count,
  MIN(detected_at) AS first_detected_at,
  MAX(detected_at) AS last_detected_at`;

function sortClause(q, { strict }) {
  let column = 'detected_at';
  if (q.sort) {
    if (SORT_COLUMNS.has(q.sort)) column = q.sort;
    else if (strict) throw new BadRequest(`cannot sort by "${q.sort}"`);
  }
  const dir = String(q.dir ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  // Tie-broken by id so a page boundary can't show the same row twice.
  return { sql: `ORDER BY ${column} ${dir}, id DESC`, dir };
}

/** @param {import('fastify').FastifyInstance} app */
export default async function opportunityRoutes(app) {
  const pg = reportingDb(app.pg);

  app.get('/opportunity-projections', async (req, reply) => {
    const q = req.query;
    const page = parseIntParam(q.page, { fallback: 1 });
    const pageSize = parseIntParam(q.page_size, { max: 200, fallback: 25 });
    const sort = sortClause(q, { strict: true });
    const where = projectionFilters(q);

    const { rows: statRows } = await pg.query(`SELECT ${STATS_SELECT} FROM opportunity_projections ${where.sql}`, where.params);
    const stats = statRows[0];
    const summary = { ...stats };
    delete summary.first_detected_at;
    delete summary.last_detected_at;
    if (stats.first_detected_at) summary.first_detected_at = rfc3339(stats.first_detected_at);
    if (stats.last_detected_at) summary.last_detected_at = rfc3339(stats.last_detected_at);

    const params = [...where.params, pageSize, (page - 1) * pageSize];
    const { rows } = await pg.query(
      `SELECT * FROM opportunity_projections ${where.sql} ${sort.sql} LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    reply.header('cache-control', NO_CACHE);
    return {
      projections: rows.map(models.projection),
      summary,
      page,
      page_size: pageSize,
      total: summary.count,
      total_pages: Math.ceil(summary.count / pageSize),
      sort: q.sort || 'detected_at',
      dir: sort.dir.toLowerCase(),
    };
  });

  // Opportunities the wallets could not fund at the best-price size, or that
  // ended in a refusal or a failed execution - and what each venue would have
  // needed to hold to take them. See lib/missed.js.
  app.get('/missed-opportunities', async (req, reply) => {
    const q = req.query;
    const page = parseIntParam(q.page, { fallback: 1 });
    const pageSize = parseIntParam(q.page_size, { max: 200, fallback: 25 });
    const coverage = parseIntParam(q.coverage, { max: 100, fallback: 90 });
    const reason = q.reason || '';
    if (reason && !REASONS.includes(reason)) throw new BadRequest(`reason must be one of ${REASONS.join(', ')}`);
    const sortKey = q.sort || 'detected_at';
    if (!MISSED_SORTS[sortKey]) throw new BadRequest(`cannot sort by "${sortKey}"`);
    const asc = String(q.dir ?? '').toLowerCase() === 'asc';
    // The share of min(top ask size, top bid size) both legs are sized at, in
    // percent; omitted, each row keeps the fraction it was recorded with.
    let fractionPct = null;
    if (q.fraction !== undefined && q.fraction !== '') {
      fractionPct = parseIntParam(q.fraction, { max: 100, fallback: null });
      if (fractionPct === null) throw new BadRequest('fraction must be a whole percent from 1 to 100');
    }
    let profitableOnly = false;
    if (q.profitable) {
      profitableOnly = parseGoBool(q.profitable);
      if (profitableOnly === null) throw new BadRequest('profitable must be true or false');
    }
    const where = projectionFilters(q);

    const fractionSql = fractionPct === null ? FRACTION : `${where.bind(fractionPct / 100)}::numeric`;
    const params = [...where.params, MISSED_LIMIT];
    const [{ rows: raw }, { rows: symbolRows }, entries, botConfig] = await Promise.all([
      pg.query(
        `SELECT p.id, p.detected_at, p.symbol, p.buy_provider, p.sell_provider,
                p.scored_buy_price, p.top_ask, p.top_ask_size, p.top_bid, p.top_bid_size,
                p.buy_fee_pct, p.sell_fee_pct, p.projected_fraction, p.projected_amount, p.placeable,
                p.buy_balance_max_amount, p.sell_balance_max_amount, p.config_max_amount,
                p.outcome, p.outcome_detail, p.simulated, p.execution_id,
                e.status AS execution_status, e.error_message AS execution_error
           FROM (SELECT * FROM opportunity_projections ${where.sql}) p
           LEFT JOIN arbitrage_executions e ON e.id = p.execution_id
          WHERE ${missedClause(fractionSql)}
          ORDER BY p.detected_at DESC, p.id DESC
          LIMIT $${params.length}`,
        params,
      ),
      pg.query('SELECT DISTINCT symbol FROM opportunity_projections ORDER BY symbol'),
      // Live balances are a reference, not a dependency: without Redis the
      // top-ups fall back to the last balance the bot saw.
      readBalanceEntries(app.redis).catch(() => null),
      // Credit lines, env-configured ones included, as the running bot counts them.
      app.bot.config().catch(() => null),
    ]);

    const fraction = fractionPct === null ? null : fractionPct / 100;
    const rows = raw
      .map((row) => analyzeRow(row, { fraction }))
      .filter((r) => r.missed && matchesReason(r, reason) && (!profitableOnly || r.net > 0));
    const key = MISSED_SORTS[sortKey];
    rows.sort((a, b) => {
      const d = key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
      return (asc ? d : -d) || (a.id < b.id ? 1 : -1);
    });

    const liveFree = entries ? (venue, asset) => freeBalanceOf(entries, venue, asset) : () => null;
    const { summary, pairs, errors_by_kind: errorsByKind } = summarize(rows);
    const topups = topupPlan(rows, coverage, liveFree, creditLookup(botConfig));
    // The bot's live rate; without a bot, the mid of the newest USDT_IRT projection.
    let usdtRate = botConfig?.usdt_rate_toman > 0 ? botConfig.usdt_rate_toman : null;
    if (!usdtRate) {
      const { rows: usdt } = await pg.query(
        `SELECT (top_ask + top_bid) / 2 AS mid FROM opportunity_projections
          WHERE symbol = 'USDT_IRT' AND top_ask > 0 AND top_bid > 0
          ORDER BY detected_at DESC LIMIT 1`,
      );
      usdtRate = usdt[0]?.mid ?? null;
    }

    reply.header('cache-control', NO_CACHE);
    return {
      rows: rows.slice((page - 1) * pageSize, page * pageSize),
      summary,
      pairs,
      errors_by_kind: errorsByKind,
      topups,
      wallet_needs: walletNeeds(topups, usdtRate),
      symbols: symbolRows.map((r) => r.symbol),
      live_balances: entries !== null,
      live_credit: botConfig !== null,
      coverage,
      fraction: fractionPct,
      profitable: profitableOnly,
      truncated: raw.length >= MISSED_LIMIT,
      page,
      page_size: pageSize,
      total: rows.length,
      total_pages: Math.ceil(rows.length / pageSize),
      sort: sortKey,
      dir: asc ? 'asc' : 'desc',
    };
  });

  // CSV of the filtered set. The UTF-8 BOM makes Excel read it as UTF-8.
  app.get('/opportunity-projections/export', async (req, reply) => {
    const where = projectionFilters(req.query);
    const sort = sortClause(req.query, { strict: false });
    const params = [...where.params, EXPORT_LIMIT];
    const { rows } = await pg.query(
      `SELECT * FROM opportunity_projections ${where.sql} ${sort.sql} LIMIT $${params.length}`,
      params,
    );

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const num = (n) => goFloat(Number(n));
    const bool = (b) => String(Boolean(b));

    let body = '\uFEFF';
    body += csvRow([
      'detected_at', 'id', 'symbol', 'buy_provider', 'sell_provider',
      'scored_buy_price', 'scored_sell_price', 'scored_profit_pct',
      'top_ask', 'top_ask_size', 'top_bid', 'top_bid_size',
      'raw_spread', 'raw_spread_pct',
      'buy_fee_pct', 'sell_fee_pct', 'total_fee_pct',
      'max_amount', 'limited_by', 'depth_max_amount',
      'buy_balance_max_amount', 'sell_balance_max_amount', 'config_max_amount',
      'depth_known', 'book_exhausted',
      'projected_fraction', 'projected_amount', 'projected_sell_amount', 'retained_usdt',
      'projected_buy_price', 'projected_sell_price',
      'gross_profit_toman', 'buy_fee_toman', 'sell_fee_toman', 'slippage_cost_toman',
      'net_profit_toman', 'net_profit_pct', 'deployed_toman',
      'best_price_known', 'best_price_matched_qty', 'best_price_amount', 'best_price_net_toman',
      'best_price_net_pct', 'best_price_deployed_toman', 'best_price_placeable',
      'placeable', 'outcome', 'outcome_detail', 'simulated',
      'traded_amount', 'execution_id', 'notes',
    ]);
    for (const r of rows) {
      const bp = models.projection(r).best_price;
      body += csvRow([
        rfc3339(r.detected_at), r.id, r.symbol, r.buy_provider, r.sell_provider,
        num(r.scored_buy_price), num(r.scored_sell_price), num(r.scored_profit_pct),
        num(r.top_ask), num(r.top_ask_size), num(r.top_bid), num(r.top_bid_size),
        num(r.raw_spread), num(r.raw_spread_pct),
        num(r.buy_fee_pct), num(r.sell_fee_pct), num(r.total_fee_pct),
        num(r.max_amount), r.limited_by, num(r.depth_max_amount),
        num(r.buy_balance_max_amount), num(r.sell_balance_max_amount), num(r.config_max_amount),
        bool(r.depth_known), bool(r.book_exhausted),
        num(r.projected_fraction), num(r.projected_amount), num(r.projected_sell_amount), num(r.retained_usdt),
        num(r.projected_buy_price), num(r.projected_sell_price),
        num(r.gross_profit), num(r.buy_fee), num(r.sell_fee), num(r.slippage_cost),
        num(r.net_profit), num(r.net_profit_pct), num(r.deployed),
        bool(bp.known), num(bp.matched_qty), num(bp.amount), num(bp.net),
        num(bp.net_pct), num(bp.deployed), bp.placeable,
        bool(r.placeable), r.outcome, r.outcome_detail ?? '', bool(r.simulated),
        num(r.traded_amount), r.execution_id ?? '', r.notes ?? '',
      ]);
    }

    reply.headers({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="opportunity-projections-${stamp}.csv"`,
      'cache-control': NO_CACHE,
    });
    return body;
  });

  // One projection in full, plus the execution it produced, if any.
  app.get('/opportunity-projections/:id', async (req, reply) => {
    let rows;
    try {
      ({ rows } = await pg.query('SELECT * FROM opportunity_projections WHERE id::text = $1', [req.params.id]));
    } catch (err) {
      return reply.code(500).send({ error: err.message });
    }
    if (rows.length === 0) return reply.code(404).send({ error: 'projection not found' });

    const row = rows[0];
    let execution = null;
    if (row.execution_id) {
      const { rows: execs } = await pg.query('SELECT * FROM arbitrage_executions WHERE id = $1', [row.execution_id]);
      execution = execs.length ? models.execution(execs[0]) : null;
    }

    reply.header('cache-control', NO_CACHE);
    return { projection: models.projection(row), execution };
  });
}
