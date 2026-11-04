import { BotClient } from '../../shared/infrastructure/bot.js';
import { isStale } from '../../shared/infrastructure/prices.js';

// Every cross-provider route for each active symbol, scored the way marketbot's
// arbitrage.evaluateRoute does. The fee table and trade constants come from the
// bot's published config, never a copy here: a separate table once drifted and
// advertised profit the executor would never trade.
//
// Routes are priced at real depth, not top of book: a 0.08 USDT best level
// multiplied out to a $5 trade advertised 2,555 Toman on a route whose books
// held ~41 Toman of profit, which the bot rightly never took.

/**
 * @param {Record<string, Record<string, object>>} tickersBySymbol symbol -> provider -> ticker
 * @param {object} cfg bot config
 * @param {number} minProfitPct net rate a route must clear; -Infinity to filter on Toman alone
 * @param {number} amount largest trade size in dollars, as the executor states it
 * @param {object} [opts]
 * @param {number|null} [opts.minProfitToman] when set, only routes netting at least this many
 *   Toman after fees, at a size both venues accept - the routes the executor would trade
 */
export function findArbitrageOpportunities(tickersBySymbol, cfg, minProfitPct, amount, now = Date.now(), { minProfitToman = null } = {}) {
  const opportunities = [];

  for (const [symbol, tickers] of Object.entries(tickersBySymbol)) {
    const quotes = Object.entries(tickers)
      .filter(([, t]) => !isStale(t, now))
      .map(([provider, t]) => ({ provider, bid: t.BestBid, ask: t.BestAsk, bids: bidLevels(t), asks: askLevels(t) }))
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));

    for (const buy of quotes) {
      for (const sell of quotes) {
        if (buy.provider === sell.provider || buy.ask <= 0 || sell.bid <= 0) continue;

        const buyFeePct = BotClient.feeFor(cfg, buy.provider);
        const sellFeePct = BotClient.feeFor(cfg, sell.provider);

        // The size that nets the most, up to the largest configured trade -
        // the executor never trades past where the books stop paying.
        const ceiling = tradeQuantity(symbol, buy.ask, amount, cfg);
        const best = profitMaximizingQuantity(buy.asks, sell.bids, buyFeePct, sellFeePct, ceiling);
        const qty = best.known && best.qty > 0 ? best.qty : ceiling;
        if (!(qty > 0)) continue;

        const askPrice = bookVWAP(buy.asks, qty);
        const bidPrice = bookVWAP(sell.bids, qty);
        if (!(askPrice > 0) || !(bidPrice > 0)) continue;

        const rawSpread = bidPrice - askPrice;
        // A fee is a percentage of each leg's traded VALUE, not its quantity.
        const feePerUnit = askPrice * (buyFeePct / 100) + bidPrice * (sellFeePct / 100);
        const profitPerUnit = rawSpread - feePerUnit;
        const profitPct = (profitPerUnit / askPrice) * 100;
        const profit = profitPerUnit * qty;

        if (profitPct < minProfitPct) continue;

        const placeable = placeableAt(cfg, symbol, [buy.provider, sell.provider], qty);
        if (minProfitToman !== null && (profit < minProfitToman || !placeable)) continue;

        // How much the books would pay on at all, past the configured size.
        const depth = profitMaximizingQuantity(buy.asks, sell.bids, buyFeePct, sellFeePct, Infinity);

        opportunities.push({
          id: `${buy.provider}_${sell.provider}_${symbol}_${BigInt(now) * 1_000_000n + BigInt(opportunities.length)}`,
          buy_provider: buy.provider,
          sell_provider: sell.provider,
          symbol,
          buy_price: askPrice,
          sell_price: bidPrice,
          buy_top_price: buy.ask,
          sell_top_price: sell.bid,
          raw_spread: rawSpread,
          raw_spread_pct: (rawSpread / askPrice) * 100,
          buy_fee_pct: buyFeePct,
          sell_fee_pct: sellFeePct,
          // A share of the buy notional, so raw - fees == profit.
          total_fee_pct: (feePerUnit / askPrice) * 100,
          fees: feePerUnit * qty,
          profit_after_fees: profit,
          profit_pct: profitPct,
          min_amount: qty,
          max_amount: depth.known ? depth.qty : qty,
          recommended_amount: qty,
          estimated_profit: profit,
          placeable,
          timestamp: new Date(now).toISOString(),
        });
      }
    }
  }

  return opportunities.sort((a, b) => b.profit_pct - a.profit_pct);
}

// A book side as the bot's domain.Ticker.BidLevels/AskLevels read it: the full
// levels when published, else the top of book alone (size 0 = depth unknown).
function bidLevels(t) {
  if (Array.isArray(t.Bids) && t.Bids.length) return t.Bids;
  return t.BestBid > 0 ? [{ Price: t.BestBid, Size: t.BidSize || 0 }] : [];
}

function askLevels(t) {
  if (Array.isArray(t.Asks) && t.Asks.length) return t.Asks;
  return t.BestAsk > 0 ? [{ Price: t.BestAsk, Size: t.AskSize || 0 }] : [];
}

/**
 * Volume-weighted price of filling qty against levels, as marketbot's bookVWAP:
 * an unsized top level is depth unknown and prices at the top; 0 when the book
 * cannot fill qty.
 */
export function bookVWAP(levels, qty) {
  let notional = 0;
  let filled = 0;
  for (const l of levels) {
    if (!(l.Price > 0)) continue;
    if (!(l.Size > 0)) {
      if (filled <= 0) return l.Price;
      break;
    }
    const take = Math.min(l.Size, qty - filled);
    notional += take * l.Price;
    filled += take;
    if (filled >= qty - 1e-8) return notional / filled;
  }
  return 0;
}

/**
 * The quantity, at most limit, that nets the most Toman after both fees, as
 * marketbot's profitMaximizingQuantity: walk both books in matched slices and
 * stop where a slice's bid*(1-fee) - ask*(1+fee) turns negative.
 */
export function profitMaximizingQuantity(asks, bids, buyFeePct, sellFeePct, limit) {
  if (!asks.length || !bids.length || !(limit > 0)) return { qty: 0, known: false };
  if (!(asks[0].Size > 0) || !(bids[0].Size > 0)) return { qty: 0, known: false };

  const bf = buyFeePct / 100;
  const sf = sellFeePct / 100;
  let qty = 0;
  let i = 0;
  let j = 0;
  let remAsk = asks[0].Size;
  let remBid = bids[0].Size;
  while (i < asks.length && j < bids.length && qty < limit - 1e-8) {
    const a = asks[i].Price;
    const b = bids[j].Price;
    if (!(a > 0) || !(b > 0) || b * (1 - sf) - a * (1 + bf) <= 0) break;

    const take = Math.min(remAsk, remBid, limit - qty);
    qty += take;
    remAsk -= take;
    remBid -= take;
    if (remAsk <= 1e-8) {
      i += 1;
      if (i === asks.length || !(asks[i].Size > 0)) break;
      remAsk = asks[i].Size;
    }
    if (remBid <= 1e-8) {
      j += 1;
      if (j === bids.length || !(bids[j].Size > 0)) break;
      remBid = bids[j].Size;
    }
  }
  return { qty, known: true };
}

// Whether every leg's venue accepts qty, from the bot's published order limits.
// A venue the snapshot says nothing about is left to the venue, as the bot does.
function placeableAt(cfg, symbol, providers, qty) {
  const limits = cfg.order_limits?.[symbol] ?? [];
  for (const code of providers) {
    const l = limits.find((x) => String(x.provider).toLowerCase() === String(code).toLowerCase());
    if (!l) continue;
    if (l.tradable === false || qty < (l.min_order_qty || 0)) return false;
  }
  return true;
}

/**
 * The base quantity of a `usd`-dollar trade, as marketbot's
 * Executor.tradeQuantity sizes it: exactly `usd` on a USDT pair, and `usd`
 * dollars' worth at the bot's live USDT rate on any other - never `usd` coins,
 * which on BTC_IRT is 2 BTC. Before the bot has a rate, the reference rate its
 * trade_notional_toman was stated at.
 */
export function tradeQuantity(symbol, price, usd, cfg) {
  if (!(price > 0) || !(usd > 0)) return 0;
  if (String(symbol).split('_')[0] === 'USDT') return usd;
  const rate = cfg.usdt_rate_toman > 0
    ? cfg.usdt_rate_toman
    : cfg.trade_notional_toman / cfg.trade_amount_usdt;
  return rate > 0 ? (usd * rate) / price : 0;
}
