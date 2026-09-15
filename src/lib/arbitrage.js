import { BotClient } from './bot.js';
import { isStale } from './prices.js';

// Every profitable cross-provider route for each active symbol, scored the way
// marketbot's arbitrage.evaluateRoute does. The fee table and trade constants
// come from the bot's published config, never a copy here: a separate table
// once drifted and advertised profit the executor would never trade.

/**
 * @param {Record<string, Record<string, object>>} tickersBySymbol symbol -> provider -> ticker
 * @param {object} cfg bot config
 * @param {number} minProfitPct
 * @param {number} amount
 */
export function findArbitrageOpportunities(tickersBySymbol, cfg, minProfitPct, amount, now = Date.now()) {
  const opportunities = [];

  for (const [symbol, tickers] of Object.entries(tickersBySymbol)) {
    const quotes = Object.entries(tickers)
      .filter(([, t]) => !isStale(t, now))
      .map(([provider, t]) => ({ provider, bid: t.BestBid, bidSize: t.BidSize, ask: t.BestAsk, askSize: t.AskSize }))
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));

    for (const buy of quotes) {
      for (const sell of quotes) {
        if (buy.provider === sell.provider || buy.ask <= 0 || sell.bid <= 0) continue;

        // Not filtered on a positive raw spread: min_profit alone decides what
        // is shown, so a correctly idle bot doesn't look broken. Pass a
        // negative min_profit to see how close the market is.
        const rawSpread = sell.bid - buy.ask;
        const rawSpreadPct = (rawSpread / buy.ask) * 100;

        const buyFeePct = BotClient.feeFor(cfg, buy.provider);
        const sellFeePct = BotClient.feeFor(cfg, sell.provider);

        // A fee is a percentage of each leg's traded VALUE, not its quantity.
        const feePerUnit = buy.ask * (buyFeePct / 100) + sell.bid * (sellFeePct / 100);
        const profitPerUnit = rawSpread - feePerUnit;
        const profitPct = (profitPerUnit / buy.ask) * 100;
        // A share of the buy notional, so raw - fees == profit.
        const totalFeePct = (feePerUnit / buy.ask) * 100;

        if (profitPct < minProfitPct) continue;

        opportunities.push({
          id: `${buy.provider}_${sell.provider}_${symbol}_${BigInt(now) * 1_000_000n + BigInt(opportunities.length)}`,
          buy_provider: buy.provider,
          sell_provider: sell.provider,
          symbol,
          buy_price: buy.ask,
          sell_price: sell.bid,
          raw_spread: rawSpread,
          raw_spread_pct: rawSpreadPct,
          buy_fee_pct: buyFeePct,
          sell_fee_pct: sellFeePct,
          total_fee_pct: totalFeePct,
          fees: feePerUnit * amount,
          profit_after_fees: profitPerUnit * amount,
          profit_pct: profitPct,
          // The executor's floor: a Toman notional as a quantity at this price.
          min_amount: cfg.min_trade_notional_toman / buy.ask,
          // Context only - the executor sizes from configuration, not depth.
          max_amount: Math.min(buy.askSize, sell.bidSize),
          recommended_amount: amount,
          estimated_profit: profitPerUnit * amount,
          timestamp: new Date(now).toISOString(),
        });
      }
    }
  }

  return opportunities.sort((a, b) => b.profit_pct - a.profit_pct);
}
