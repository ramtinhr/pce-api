// Balance-verified profit, ported from marketbot/internal/snapshot. Pure reads
// over balance_snapshots - the bot takes the snapshots, this only diffs them.

import { NotFoundError } from '../../shared/infrastructure/prices.js';

export const REASON_STARTUP = 'startup';
export const REASON_PRE = 'pre_arbitrage';
export const REASON_POST = 'post_arbitrage';

// Only executions that actually placed an order: an older build snapshotted
// before the balance check, leaving pre/post pairs around trades that never ran.
const PLACED_EXECUTIONS = `execution_id IN (
  SELECT id FROM arbitrage_executions
  WHERE simulated = false
    AND (COALESCE(buy_order_id, '') <> '' OR COALESCE(sell_order_id, '') <> '')
)`;

/**
 * The assets a diff reports: the quote asset, every asset of the pairs the bot
 * trades (from its published config) and anything recorded in either group.
 * Snapshots only ever store tracked assets, so the union reproduces the bot's
 * own list without keeping a copy of it here.
 */
export function trackedAssets(tradedSymbols, ...groupTotals) {
  const assets = new Set(['IRT']);
  for (const symbol of tradedSymbols ?? []) {
    const [base, quote] = symbol.split('_');
    if (base) assets.add(base);
    if (quote) assets.add(quote);
  }
  for (const totals of groupTotals) for (const a of Object.keys(totals ?? {})) assets.add(a);
  return [...assets].sort();
}

function sameSets(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** Per-execution pre/post totals from snapshot rows. */
export function accumulateByExecution(rows) {
  const byExec = new Map();
  for (const r of rows) {
    if (!r.execution_id) continue;
    let acc = byExec.get(r.execution_id);
    if (!acc) {
      acc = { pre: {}, post: {}, preProvs: new Set(), postProvs: new Set(), preSeen: false, postSeen: false, at: null };
      byExec.set(r.execution_id, acc);
    }
    if (r.reason === REASON_PRE) {
      acc.pre[r.asset] = (acc.pre[r.asset] ?? 0) + r.total;
      acc.preProvs.add(r.provider);
      acc.preSeen = true;
    } else if (r.reason === REASON_POST) {
      acc.post[r.asset] = (acc.post[r.asset] ?? 0) + r.total;
      acc.postProvs.add(r.provider);
      acc.postSeen = true;
      if (acc.at === null || r.created_at > acc.at) acc.at = r.created_at;
    }
  }
  return byExec;
}

const delta = (acc, asset) => (acc.post[asset] ?? 0) - (acc.pre[asset] ?? 0);

/** Verified diffs bucketed by the calendar day (UTC) of the post snapshot. */
export function dailyProfitFromRows(rows) {
  const byDay = new Map();
  for (const acc of accumulateByExecution(rows).values()) {
    if (!acc.preSeen || !acc.postSeen) continue;
    const date = acc.at.toISOString().slice(0, 10);
    let row = byDay.get(date);
    if (!row) {
      row = { date, usdt: 0, irt: 0, trades: 0, excluded_trades: 0 };
      byDay.set(date, row);
    }
    // Diffing an incomplete reading against a complete one books a provider's
    // whole standing balance as phantom profit, so those are excluded.
    if (!sameSets(acc.preProvs, acc.postProvs)) {
      row.excluded_trades++;
      continue;
    }
    row.usdt += delta(acc, 'USDT');
    row.irt += delta(acc, 'IRT');
    row.trades++;
  }
  return [...byDay.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** The same diffs per trade, newest first - nothing summed. */
export function verifiedTradesFromRows(rows) {
  const out = [];
  for (const [id, acc] of accumulateByExecution(rows)) {
    if (!acc.preSeen || !acc.postSeen) continue;
    out.push({
      execution_id: id,
      at: acc.at,
      usdt: delta(acc, 'USDT'),
      irt: delta(acc, 'IRT'),
      reliable: sameSets(acc.preProvs, acc.postProvs),
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

export async function loadPrePostRows(pool, since) {
  const { rows } = await pool.query(
    `SELECT * FROM balance_snapshots
     WHERE reason IN ($1, $2) AND execution_id IS NOT NULL AND created_at >= $3 AND ${PLACED_EXECUTIONS}`,
    [REASON_PRE, REASON_POST, since],
  );
  return rows;
}

export async function groupTotals(pool, groupId) {
  const { rows } = await pool.query('SELECT * FROM balance_snapshots WHERE group_id = $1 ORDER BY provider, asset', [groupId]);
  if (rows.length === 0) throw new NotFoundError(`snapshot: group ${groupId} not found`);
  const totals = {};
  for (const r of rows) totals[r.asset] = (totals[r.asset] ?? 0) + r.total;
  return { totals, rows };
}

export async function groupSummary(pool, groupId) {
  const { totals, rows } = await groupTotals(pool, groupId);
  const first = rows[0];
  return {
    group_id: groupId,
    reason: first.reason,
    ...(first.execution_id ? { execution_id: first.execution_id } : {}),
    created_at: first.created_at,
    totals,
    providers: [...new Set(rows.map((r) => r.provider))].sort(),
  };
}

/** Latest group, optionally for one reason (empty matches any). */
export async function latestGroupId(pool, reason) {
  const params = reason ? [reason] : [];
  const where = reason ? 'WHERE reason = $1' : '';
  const { rows } = await pool.query(`SELECT group_id FROM balance_snapshots ${where} ORDER BY created_at DESC LIMIT 1`, params);
  if (rows.length === 0) throw new NotFoundError(`snapshot: no snapshot found (reason="${reason}"): record not found`);
  return rows[0].group_id;
}

function prefixed(prefix, err) {
  return Object.assign(new Error(`${prefix}${err.message}`), { statusCode: err.statusCode ?? 500 });
}

export async function diffGroups(pool, fromId, toId, tradedSymbols) {
  const from = await groupSummary(pool, fromId).catch((err) => {
    throw prefixed('snapshot: from group: ', err);
  });
  const to = await groupSummary(pool, toId).catch((err) => {
    throw prefixed('snapshot: to group: ', err);
  });

  const diff = {};
  let allNonNegative = true;
  let anyPositive = false;
  for (const asset of trackedAssets(tradedSymbols, from.totals, to.totals)) {
    const d = (to.totals[asset] ?? 0) - (from.totals[asset] ?? 0);
    diff[asset] = d;
    if (d < 0) allNonNegative = false;
    else if (d > 0) anyPositive = true;
  }

  return {
    from,
    to,
    diff,
    profitable: allNonNegative && anyPositive,
    // False when the groups captured different providers: such a diff books a
    // missing provider's standing balance as a gain or loss, and must never be
    // summed as profit.
    reliable: from.providers.join('\n') === to.providers.join('\n'),
  };
}

export async function executionDiff(pool, executionId, tradedSymbols) {
  const groupFor = async (reason) => {
    const { rows } = await pool.query(
      'SELECT group_id FROM balance_snapshots WHERE execution_id = $1 AND reason = $2 ORDER BY created_at DESC LIMIT 1',
      [executionId, reason],
    );
    if (rows.length === 0) {
      throw new NotFoundError(`snapshot: no ${reason} snapshot for execution ${executionId}: record not found`);
    }
    return rows[0].group_id;
  };
  const fromId = await groupFor(REASON_PRE);
  const toId = await groupFor(REASON_POST);
  return diffGroups(pool, fromId, toId, tradedSymbols);
}
