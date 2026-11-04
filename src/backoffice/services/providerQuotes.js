// Every venue's top of book for one pair, with each side restated net of that
// venue's fee - the figures the executor actually scores a route on. Built from
// what the bot already published (Redis tickers + its config snapshot), so the
// dashboard's provider tiles cost no exchange traffic: they used to health-check
// and fetch a ticker from every venue live on each 2s poll, against the same
// rate limit trading draws on.

import { BotClient } from '../../shared/infrastructure/bot.js';
import { SNAPSHOT_TTL_MS } from '../../shared/infrastructure/prices.js';

/**
 * @param {object} args
 * @param {Record<string, object>} args.tickers Redis tickers for the pair, keyed by venue
 * @param {object} args.cfg the bot's published config
 * @param {number} [args.now]
 */
export function buildProviderQuotes({ tickers, cfg, now = Date.now() }) {
  const infos = new Map((cfg.providers || []).map((p) => [p.code, p]));
  // Registered venues always get a tile, quote or not; a quote from a venue the
  // bot no longer has registered still shows, so nothing silently disappears.
  const codes = [...new Set([...infos.keys(), ...Object.keys(tickers || {})])].sort();

  const providers = codes.map((code) => {
    const info = infos.get(code) || {};
    const t = tickers?.[code];
    const feePct = BotClient.feeFor(cfg, code);
    // The executor's own limit for this venue when the bot publishes it; the
    // snapshot TTL otherwise, which is what every other endpoint here uses.
    const maxAgeS = info.max_ticker_age_s > 0 ? info.max_ticker_age_s : SNAPSHOT_TTL_MS / 1000;

    const out = {
      code,
      circuit_state: info.circuit_state || null,
      order_circuit_state: info.order_circuit_state || null,
      fee_pct: feePct,
      max_age_s: maxAgeS,
      has_quote: false,
    };

    const bid = Number(t?.BestBid);
    const ask = Number(t?.BestAsk);
    if (t && bid > 0 && ask > 0) {
      const observed = Date.parse(t.Timestamp);
      const ageS = Number.isFinite(observed) ? Math.max(0, (now - observed) / 1000) : null;
      Object.assign(out, {
        has_quote: true,
        bid,
        ask,
        bid_size: Number(t.BidSize) || 0,
        ask_size: Number(t.AskSize) || 0,
        // What selling one unit here nets, and what buying one costs, after fee.
        // The same two expressions as profitPctOf in the bot.
        bid_net: bid * (1 - feePct / 100),
        ask_net: ask * (1 + feePct / 100),
        spread: ask - bid,
        spread_pct: ((ask - bid) / ask) * 100,
        age_s: ageS,
        stale: ageS === null || ageS > maxAgeS,
      });
    }

    out.status = statusOf(out);
    return out;
  });

  const tradable = providers.filter((p) => p.status === 'live');
  const bestBuy = tradable.reduce((m, p) => (!m || p.ask_net < m.ask_net ? p : m), null);
  const bestSell = tradable.reduce((m, p) => (!m || p.bid_net > m.bid_net ? p : m), null);
  for (const p of providers) {
    p.best_to_buy = p === bestBuy;
    p.best_to_sell = p === bestSell;
  }

  const route = bestRoute(tradable);
  if (route && cfg.trade_notional_toman > 0) {
    // What that edge is worth on one trade of the size the bot places, against
    // the floor it trades at. Top of book only: the executor walks the book for
    // the full size, so on a thin top level its figure is lower than this one.
    route.trade_notional_toman = cfg.trade_notional_toman;
    route.trade_profit_toman = (route.profit_pct / 100) * cfg.trade_notional_toman;
    if (typeof cfg.min_profit_toman === 'number') {
      route.min_profit_toman = cfg.min_profit_toman;
      route.clears_min_profit = route.trade_profit_toman >= cfg.min_profit_toman;
    }
  }

  return { providers, best_route: route };
}

/** One word for the tile's badge: why this venue's quote can or cannot be used. */
function statusOf(p) {
  if (p.circuit_state === 'open') return 'circuit_open';
  if (!p.has_quote) return 'no_quote';
  if (p.stale) return 'stale';
  return 'live';
}

/**
 * The best buy-here-sell-there pair among live venues, top of book, after both
 * fees - or null with fewer than two. Every ordered pair is scored, since the
 * cheapest ask and the richest bid can sit on the same venue.
 */
function bestRoute(venues) {
  let best = null;
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy === sell) continue;
      const netPerUnit = sell.bid_net - buy.ask_net;
      if (best && netPerUnit <= best.net_per_unit) continue;
      best = {
        buy_provider: buy.code,
        sell_provider: sell.code,
        buy_price: buy.ask,
        sell_price: sell.bid,
        buy_net: buy.ask_net,
        sell_net: sell.bid_net,
        net_per_unit: netPerUnit,
        profit_pct: (netPerUnit / buy.ask) * 100,
      };
    }
  }
  return best;
}
