// Missed opportunities: projections the bot could not have taken at the
// best-price size - ProjectedFraction (70%) of min(top ask size, top bid size),
// the same order models.bestPrice sizes - because a wallet was short, or that
// ended in a refusal or a failed execution. And, from those, how much each
// venue's wallet would have needed to hold to take them.
//
// Pure, so the arithmetic is testable without a database. The SQL prefilter in
// routes/opportunities.js narrows the rows; the verdict here is the one served.

import { bestPrice } from './projection.js';
import { rfc3339 } from '../../shared/utils/format.js';

// Outcomes that are not a failure: the route traded, or lost the tick to a
// better one. Every other outcome is a refusal and is listed as an error.
const NOT_ERRORS = new Set(['executed', 'skipped_not_best']);

// Executor.tradeGate returns this for a route it cannot size (no USDT price, so
// config_max_amount is 0 too) and for one the wallets cannot fund at the bot's
// own trade size. The second is a balance miss, not an error.
const BELOW_MIN_TRADE = 'skipped_below_min_trade';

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

/**
 * The leg whose wallet refused a skipped_below_min_trade row, or null when the
 * refusal was not the wallets'. Executor.fundableQuantity caps the trade at the
 * smaller of the two legs, so that leg is the one it named.
 */
function walletRefusal(row, tradeSize) {
  if (row.outcome !== BELOW_MIN_TRADE || !(tradeSize > 0)) return null;
  const buyCap = row.buy_balance_max_amount;
  const sellCap = row.sell_balance_max_amount;
  let side = null;
  if (buyCap >= 0 && (sellCap < 0 || buyCap <= sellCap)) side = 'buy';
  else if (sellCap >= 0) side = 'sell';
  if (!side) return null;
  return (side === 'buy' ? buyCap : sellCap) < tradeSize ? side : null;
}

/**
 * One projection row (joined with its execution's status) judged against the
 * best-price size: `fraction` (0-1] of min(top ask size, top bid size), the one
 * quantity both legs trade, or the row's own projected_fraction when omitted.
 */
export function analyzeRow(row, { fraction = null } = {}) {
  const bp = bestPrice(fraction ? { ...row, projected_fraction: fraction } : row);
  const [base, quote] = splitSymbol(row.symbol);
  const target = bp.known ? bp.amount : null;

  // The buy cap was sized at the scored price with the fee on top (see
  // Executor.balanceCaps), so the same per-unit cost turns it back into the
  // quote asset the wallet held, and the target into what it needed to hold.
  const perUnit = (Number(row.scored_buy_price) || Number(row.top_ask) || 0) * (1 + (Number(row.buy_fee_pct) || 0) / 100);
  let buy = leg('buy', row.buy_provider, quote, row.buy_balance_max_amount, target, perUnit);
  let sell = leg('sell', row.sell_provider, base, row.sell_balance_max_amount, target, 1);

  // A wallet refusal is judged at the bot's own trade size too: it could not
  // fund even that, whatever the top of book held. config_max_amount is the
  // largest size the bot draws, so it is the one to size the wallet for.
  const tradeSize = Number(row.config_max_amount) || 0;
  const refusedLeg = walletRefusal(row, tradeSize);
  const refusedTarget = Math.max(target ?? 0, tradeSize);
  if (refusedLeg === 'buy') buy = leg('buy', row.buy_provider, quote, row.buy_balance_max_amount, refusedTarget, perUnit);
  if (refusedLeg === 'sell') sell = leg('sell', row.sell_provider, base, row.sell_balance_max_amount, refusedTarget, 1);

  let error = null;
  if (row.execution_status === 'failed') error = { kind: 'execution_failed', message: row.execution_error || '' };
  else if (!NOT_ERRORS.has(row.outcome) && !refusedLeg) error = { kind: row.outcome, message: row.outcome_detail || '' };

  // A wallet short of a size that would have lost money missed nothing. A
  // wallet refusal already cleared the bot's minimum profit at its trade size.
  const profitable = bp.known && bp.net > 0;
  const reasons = [];
  if ((profitable || refusedLeg === 'buy') && buy.short) reasons.push('buy_balance');
  if ((profitable || refusedLeg === 'sell') && sell.short) reasons.push('sell_balance');
  if (error) reasons.push('error');

  return {
    id: row.id,
    detected_at: rfc3339(row.detected_at),
    symbol: row.symbol,
    buy_provider: row.buy_provider,
    sell_provider: row.sell_provider,
    simulated: Boolean(row.simulated),
    outcome: row.outcome,
    outcome_detail: row.outcome_detail || '',
    wallet_refusal: refusedLeg,
    execution_id: row.execution_id ?? null,
    known: bp.known,
    matched_qty: bp.matched_qty,
    target_qty: target,
    top_ask: row.top_ask,
    top_bid: row.top_bid,
    gross: bp.gross,
    fees: bp.buy_fee + bp.sell_fee,
    deployed: bp.deployed,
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
 * A venue's credit line in one asset, from the config the bot publishes
 * (botbridge providerInfo.credit: asset to an amount or "unlimited"): a number,
 * Infinity for unlimited, or null for every lookup when no bot is publishing -
 * env-configured lines are only visible there.
 */
export function creditLookup(cfg) {
  if (!cfg) return () => null;
  const byVenue = new Map((cfg.providers ?? []).map((p) => [String(p.code).toLowerCase(), p.credit ?? {}]));
  return (venue, asset) => {
    const raw = byVenue.get(String(venue).toLowerCase())?.[String(asset).toUpperCase()];
    if (raw === undefined || raw === null) return 0;
    if (String(raw).trim().toLowerCase() === 'unlimited') return Infinity;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
}

/**
 * Per venue and asset, what the wallet needed to hold to take the missed
 * opportunities it was short on: at the chosen coverage (the level that would
 * have funded that share of them) and for all of them. `liveFree` looks up
 * what the venue holds now, or null when that is not readable; `creditOf` its
 * credit line now (see creditLookup), or null when that is not known.
 *
 * A leg's have and need are spendable - free plus credit - because that is
 * what Executor.balanceCaps sized the caps from. The live comparison adds the
 * credit back for the same reason, so a top-up is what the free balance lacks.
 */
export function topupPlan(rows, coverage, liveFree = () => null, creditOf = () => null) {
  const groups = new Map();
  for (const r of rows) {
    // Only balance misses size a top-up; an error row's wallets may have been fine.
    for (const l of [r.buy, r.sell]) {
      if (!l.short || !r.reasons.includes(`${l.side}_balance`)) continue;
      const key = `${l.side}|${l.venue}|${l.asset}`;
      let g = groups.get(key);
      if (!g) {
        g = { side: l.side, venue: l.venue, asset: l.asset, entries: [], last_seen_at: null, last_seen_have: null, last_price: null };
        groups.set(key, g);
      }
      g.entries.push({ need: l.need, shortfall: l.shortfall, net: r.net });
      if (!g.last_seen_at || r.detected_at > g.last_seen_at) {
        g.last_seen_at = r.detected_at;
        g.last_seen_have = l.have;
        // What one unit of a sell leg's coin fetched in Toman, to value it.
        g.last_price = l.side === 'sell' ? r.top_bid : null;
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
    const credit = creditOf(g.venue, g.asset);
    // Against what the venue can spend now when both halves are readable, else
    // against the last spendable balance the bot saw while it was short.
    const liveBasis = live !== null && live !== undefined && credit !== null && credit !== undefined;
    const base = liveBasis ? live + credit : g.last_seen_have ?? 0;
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
      last_price_toman: g.last_price,
      live_free: live ?? null,
      // JSON has no Infinity, so an unlimited line is sent as its config spelling.
      live_credit: credit === Infinity ? 'unlimited' : credit ?? null,
      topup_basis: liveBasis ? 'live' : 'last_seen',
      topup: Math.max(0, required - base),
      topup_all: Math.max(0, requiredAll - base),
    });
  }
  // The venue costing the most profit first.
  return plan.sort((a, b) => b.missed_net - a.missed_net || a.venue.localeCompare(b.venue));
}

const TOMAN_NAMES = new Set(['IRT', 'TMN', 'IRR']);

/** One unit of `asset` in Toman: 1 for Toman, the USDT rate for USDT, else the price the plan last saw. */
function tomanPerUnit(asset, lastPrice, usdtRate) {
  const a = String(asset).toUpperCase();
  if (TOMAN_NAMES.has(a)) return a === 'IRR' ? 0.1 : 1;
  if (a === 'USDT' && usdtRate > 0) return usdtRate;
  return lastPrice > 0 ? lastPrice : null;
}

/**
 * The top-up plan totalled per side, in Toman and USDT, so wallets holding
 * different assets add up. A sell wallet's coin is valued at the last top bid
 * it was short against. `usdtRate` is Toman per USDT, or null when unknown -
 * the USDT figures are then null too. Assets that cannot be valued are listed
 * under `unpriced` rather than counted as zero.
 */
export function walletNeeds(plan, usdtRate) {
  const side = () => ({ wallets: 0, short_wallets: 0, topup_toman: 0, topup_all_toman: 0, topup_usdt: null, topup_all_usdt: null, assets: [], unpriced: [] });
  const out = { buy: side(), sell: side(), usdt_rate_toman: usdtRate > 0 ? usdtRate : null };
  const assets = { buy: new Map(), sell: new Map() };

  for (const g of plan) {
    const s = out[g.side];
    s.wallets++;
    if (g.topup > 0) s.short_wallets++;
    const perUnit = tomanPerUnit(g.asset, g.last_price_toman, usdtRate);
    if (perUnit === null) {
      if (g.topup_all > 0) s.unpriced.push(g.asset);
    } else {
      s.topup_toman += g.topup * perUnit;
      s.topup_all_toman += g.topup_all * perUnit;
    }
    const a = assets[g.side].get(g.asset) ?? { asset: g.asset, topup: 0, topup_all: 0 };
    a.topup += g.topup;
    a.topup_all += g.topup_all;
    assets[g.side].set(g.asset, a);
  }

  for (const key of ['buy', 'sell']) {
    const s = out[key];
    if (out.usdt_rate_toman) {
      s.topup_usdt = s.topup_toman / out.usdt_rate_toman;
      s.topup_all_usdt = s.topup_all_toman / out.usdt_rate_toman;
    }
    s.assets = [...assets[key].values()].filter((a) => a.topup_all > 0).sort((x, y) => x.asset.localeCompare(y.asset));
    s.unpriced = [...new Set(s.unpriced)].sort();
  }
  return out;
}

/** Totals over the missed set, per pair, and per kind of error. */
export function summarize(rows) {
  const summary = {
    count: rows.length,
    balance_short: 0,
    buy_short: 0,
    sell_short: 0,
    errors: 0,
    // Money totals are over the rows that net a profit at the chosen size: a
    // losing size was never an opportunity to miss.
    profitable: 0,
    missed_gross: 0,
    missed_fees: 0,
    missed_net: 0,
    missed_deployed: 0,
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
    if (r.net > 0) {
      summary.profitable++;
      summary.missed_gross += r.gross;
      summary.missed_fees += r.fees;
      summary.missed_net += r.net;
      summary.missed_deployed += r.deployed;
    }
    // Quantity is only totalled per pair: across pairs it adds USDT to BTC.
    if (!summary.first_detected_at || r.detected_at < summary.first_detected_at) summary.first_detected_at = r.detected_at;
    if (!summary.last_detected_at || r.detected_at > summary.last_detected_at) summary.last_detected_at = r.detected_at;

    const p = pairs.get(r.symbol)
      ?? { symbol: r.symbol, count: 0, balance_short: 0, errors: 0, missed_gross: 0, missed_net: 0, missed_qty: 0 };
    p.count++;
    if (buyShort || sellShort) p.balance_short++;
    if (r.error) p.errors++;
    if (r.net > 0) {
      p.missed_gross += r.gross;
      p.missed_net += r.net;
      p.missed_qty += r.target_qty;
    }
    pairs.set(r.symbol, p);
  }

  return {
    summary,
    pairs: [...pairs.values()].sort((a, b) => b.missed_net - a.missed_net),
    errors_by_kind: [...errors.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
  };
}
