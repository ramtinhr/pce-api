// Missed opportunities: projections the bot could not have taken at the
// best-price size - ProjectedFraction (70%) of min(top ask size, top bid size),
// the same order models.bestPrice sizes - because a wallet was short, or that
// ended in a refusal or a failed execution. And, from those, how much each
// venue's wallet would have needed to hold to take them.
//
// Pure, so the arithmetic is testable without a database. The SQL prefilter in
// routes/opportunities.js narrows the rows; the verdict here is the one served.

import { bestPrice } from './projection.js';
import { rfc3339 } from './format.js';

// Outcomes that are not a failure: the route traded, or lost the tick to a
// better one. Every other outcome is a refusal and is listed as an error.
const NOT_ERRORS = new Set(['executed', 'skipped_not_best']);

export const REASONS = ['buy_balance', 'sell_balance', 'balance', 'error'];

export function splitSymbol(symbol) {
  const i = String(symbol).indexOf('_');
  return i > 0 ? [symbol.slice(0, i), symbol.slice(i + 1)] : [String(symbol), ''];
}

// One leg's wallet against the target size. cap is the projection's balance
// cap in base asset, -1 when the bot had no cached balance for the venue;
// perUnit converts it to the leg's own asset (quote per base, fee included, for
// the buy leg; 1 for the sell leg, which holds base).
function leg(side, venue, asset, cap, target, perUnit) {
  const known = cap >= 0;
  const out = { side, venue, asset, known, have: null, need: null, shortfall: 0, short: false };
  if (known) out.have = cap * perUnit;
  if (target === null) return out;
  out.need = target * perUnit;
  if (known && cap < target) {
    out.short = true;
    out.shortfall = out.need - out.have;
  }
  return out;
}

/** One projection row (joined with its execution's status) judged against the best-price size. */
export function analyzeRow(row) {
  const bp = bestPrice(row);
  const [base, quote] = splitSymbol(row.symbol);
  const target = bp.known ? bp.amount : null;

  // The buy cap was sized at the scored price with the fee on top (see
  // Executor.balanceCaps), so the same per-unit cost turns it back into the
  // quote asset the wallet held, and the target into what it needed to hold.
  const perUnit = (Number(row.scored_buy_price) || Number(row.top_ask) || 0) * (1 + (Number(row.buy_fee_pct) || 0) / 100);
  const buy = leg('buy', row.buy_provider, quote, row.buy_balance_max_amount, target, perUnit);
  const sell = leg('sell', row.sell_provider, base, row.sell_balance_max_amount, target, 1);

  let error = null;
  if (row.execution_status === 'failed') error = { kind: 'execution_failed', message: row.execution_error || '' };
  else if (!NOT_ERRORS.has(row.outcome)) error = { kind: row.outcome, message: row.outcome_detail || '' };

  // A wallet short of a size that would have lost money missed nothing.
  const profitable = bp.known && bp.net > 0;
  const reasons = [];
  if (profitable && buy.short) reasons.push('buy_balance');
  if (profitable && sell.short) reasons.push('sell_balance');
  if (error) reasons.push('error');

  return {
    id: row.id,
    detected_at: rfc3339(row.detected_at),
    symbol: row.symbol,
    buy_provider: row.buy_provider,
    sell_provider: row.sell_provider,
    simulated: Boolean(row.simulated),
    outcome: row.outcome,
    execution_id: row.execution_id ?? null,
    known: bp.known,
    matched_qty: bp.matched_qty,
    target_qty: target,
    top_ask: row.top_ask,
    top_bid: row.top_bid,
    net: bp.net,
    net_pct: bp.net_pct,
    buy,
    sell,
    error,
    reasons,
    missed: reasons.length > 0,
  };
}

export function matchesReason(r, reason) {
  if (!reason) return true;
  if (reason === 'balance') return r.reasons.includes('buy_balance') || r.reasons.includes('sell_balance');
  return r.reasons.includes(reason);
}

// The smallest value at least `coverage` percent of the sorted values fit under.
function quantile(sorted, coverage) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((coverage / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Per venue and asset, what the wallet needed to hold to take the missed
 * opportunities it was short on: at the chosen coverage (the level that would
 * have funded that share of them) and for all of them. `liveFree` looks up
 * what the venue holds now, or null when that is not readable.
 */
export function topupPlan(rows, coverage, liveFree = () => null) {
  const groups = new Map();
  for (const r of rows) {
    // Only balance misses size a top-up; an error row's wallets may have been fine.
    for (const l of [r.buy, r.sell]) {
      if (!l.short || !r.reasons.includes(`${l.side}_balance`)) continue;
      const key = `${l.side}|${l.venue}|${l.asset}`;
      let g = groups.get(key);
      if (!g) {
        g = { side: l.side, venue: l.venue, asset: l.asset, entries: [], last_seen_at: null, last_seen_have: null };
        groups.set(key, g);
      }
      g.entries.push({ need: l.need, shortfall: l.shortfall, net: r.net });
      if (!g.last_seen_at || r.detected_at > g.last_seen_at) {
        g.last_seen_at = r.detected_at;
        g.last_seen_have = l.have;
      }
    }
  }

  const plan = [];
  for (const g of groups.values()) {
    const needs = g.entries.map((e) => e.need).sort((a, b) => a - b);
    const required = quantile(needs, coverage);
    const requiredAll = needs[needs.length - 1];
    const covered = g.entries.filter((e) => e.need <= required);
    const live = liveFree(g.venue, g.asset);
    // Against what the venue holds now when that is readable, else against the
    // last balance the bot saw while it was short.
    const base = live ?? g.last_seen_have ?? 0;
    plan.push({
      side: g.side,
      venue: g.venue,
      asset: g.asset,
      count: g.entries.length,
      missed_net: g.entries.reduce((s, e) => s + e.net, 0),
      max_shortfall: Math.max(...g.entries.map((e) => e.shortfall)),
      required,
      required_all: requiredAll,
      covered_count: covered.length,
      covered_net: covered.reduce((s, e) => s + e.net, 0),
      last_seen_at: g.last_seen_at,
      last_seen_have: g.last_seen_have,
      live_free: live,
      topup_basis: live === null || live === undefined ? 'last_seen' : 'live',
      topup: Math.max(0, required - base),
      topup_all: Math.max(0, requiredAll - base),
    });
  }
  // The venue costing the most profit first.
  return plan.sort((a, b) => b.missed_net - a.missed_net || a.venue.localeCompare(b.venue));
}

/** Totals over the missed set, per pair, and per kind of error. */
export function summarize(rows) {
  const summary = {
    count: rows.length,
    balance_short: 0,
    buy_short: 0,
    sell_short: 0,
    errors: 0,
    missed_net: 0,
    missed_qty: 0,
    first_detected_at: null,
    last_detected_at: null,
  };
  const pairs = new Map();
  const errors = new Map();

  for (const r of rows) {
    const buyShort = r.reasons.includes('buy_balance');
    const sellShort = r.reasons.includes('sell_balance');
    if (buyShort || sellShort) summary.balance_short++;
    if (buyShort) summary.buy_short++;
    if (sellShort) summary.sell_short++;
    if (r.error) {
      summary.errors++;
      errors.set(r.error.kind, (errors.get(r.error.kind) || 0) + 1);
    }
    if (r.net > 0) summary.missed_net += r.net;
    if (r.target_qty) summary.missed_qty += r.target_qty;
    if (!summary.first_detected_at || r.detected_at < summary.first_detected_at) summary.first_detected_at = r.detected_at;
    if (!summary.last_detected_at || r.detected_at > summary.last_detected_at) summary.last_detected_at = r.detected_at;

    const p = pairs.get(r.symbol) ?? { symbol: r.symbol, count: 0, balance_short: 0, errors: 0, missed_net: 0, missed_qty: 0 };
    p.count++;
    if (buyShort || sellShort) p.balance_short++;
    if (r.error) p.errors++;
    if (r.net > 0) p.missed_net += r.net;
    if (r.target_qty) p.missed_qty += r.target_qty;
    pairs.set(r.symbol, p);
  }

  return {
    summary,
    pairs: [...pairs.values()].sort((a, b) => b.missed_net - a.missed_net),
    errors_by_kind: [...errors.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
  };
}
