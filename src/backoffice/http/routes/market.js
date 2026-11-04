// Live market data: what the bot publishes to Redis on every price refresh.

import { findArbitrageOpportunities } from '../../services/arbitrage.js';
import { readBalanceEntries } from '../../services/balances.js';
import { goLocalTimestamp, goTimestampInOwnZone, NO_CACHE } from '../../../shared/utils/format.js';
import { isStale, NotFoundError } from '../../../shared/infrastructure/prices.js';
import { buildProviderQuotes } from '../../services/providerQuotes.js';

const DEFAULT_SYMBOL = 'USDT_IRT';

/** @param {import('fastify').FastifyInstance} app */
export default async function marketRoutes(app) {
  const { prices, bot, redis } = app;

  app.get('/ticker/:symbol', async (req) => {
    const { symbol } = req.params;
    const { bestBid, bestAsk } = await prices.bestBidAsk(symbol);
    const tickers = await prices.get(symbol);
    return {
      symbol,
      best_bid: bestBid.BestBid,
      best_ask: bestAsk.BestAsk,
      providers: Object.entries(tickers).map(([code, t]) => ({
        provider: code,
        bid: t.BestBid,
        ask: t.BestAsk,
        bid_size: t.BidSize,
        ask_size: t.AskSize,
        stale: isStale(t),
        timestamp: t.Timestamp,
      })),
    };
  });

  // Both sides of every venue's book for one pair, raw and net of fee, plus the
  // best route between them. Read from Redis and the bot's config only - no
  // exchange call - so it is safe to poll.
  app.get('/provider-quotes', async (req, reply) => {
    const cfg = await bot.requireConfig();
    const symbol = req.query.symbol || DEFAULT_SYMBOL;
    let tickers = {};
    try {
      tickers = await prices.get(symbol);
    } catch (err) {
      // No quotes yet is still a page of venues, each saying it has none.
      if (!(err instanceof NotFoundError)) throw err;
    }
    reply.headers({ 'cache-control': NO_CACHE, pragma: 'no-cache', expires: '0' });
    return { symbol, ...buildProviderQuotes({ tickers, cfg }), timestamp: goLocalTimestamp() };
  });

  app.get('/best-prices', async (req, reply) => {
    const active = await prices.activeSymbols();
    if (active.length === 0) {
      return reply.code(404).send({ error: 'no active symbols available' });
    }

    // Default to the pair the bot was built around, then the first active one.
    const symbol = req.query.symbol || (active.includes(DEFAULT_SYMBOL) ? DEFAULT_SYMBOL : active[0]);
    if (!active.includes(symbol)) {
      return reply.code(400).send({ error: 'symbol not active', active_symbols: active });
    }

    const tickers = await prices.get(symbol);
    let bestBid = null;
    let bestAsk = null;
    const allPrices = [];
    for (const [code, t] of Object.entries(tickers)) {
      const stale = isStale(t);
      allPrices.push({ provider: code, price: stale ? 0 : t.BestBid, size: stale ? 0 : t.BidSize, stale });
      if (stale) continue;
      if (bestBid === null || t.BestBid > bestBid.price) {
        bestBid = { provider: code, price: t.BestBid, size: t.BidSize, stale: false };
      }
      if (bestAsk === null || t.BestAsk < bestAsk.price) {
        bestAsk = { provider: code, price: t.BestAsk, size: t.AskSize, stale: false };
      }
    }

    if (!bestBid || !bestAsk) {
      return reply.code(404).send({ error: 'no valid prices found' });
    }

    const spread = bestBid.price - bestAsk.price;
    reply.headers({ 'cache-control': NO_CACHE, pragma: 'no-cache', expires: '0' });
    return {
      symbol,
      best_bid: bestBid,
      best_ask: bestAsk,
      spread,
      spread_pct: bestAsk.price > 0 ? (spread / bestAsk.price) * 100 : 0,
      all_prices: allPrices,
      active_symbols: active,
      timestamp: goLocalTimestamp(),
    };
  });

  app.get('/arbitrage', async (req, reply) => {
    const cfg = await bot.requireConfig();

    // By default the routes the executor would trade: netting min_profit_toman
    // after both fees at real depth, at a size both venues accept. ?min_profit=
    // (a net rate, negative to see how close the market is) is what-if only and
    // replaces that filter.
    let minProfit = -Infinity;
    let minProfitToman = typeof cfg.min_profit_toman === 'number' ? cfg.min_profit_toman : 0;
    if (req.query.min_profit !== undefined && Number.isFinite(Number.parseFloat(req.query.min_profit))) {
      minProfit = Number.parseFloat(req.query.min_profit);
      minProfitToman = null;
    }
    // The largest size the executor trades; ?amount= is what-if sizing only.
    let amount = cfg.trade_amount_max_usd || cfg.trade_amount_usdt;
    if (req.query.amount !== undefined && Number.isFinite(Number.parseFloat(req.query.amount))) {
      amount = Number.parseFloat(req.query.amount);
    }

    const active = await prices.activeSymbols();
    const tickersBySymbol = {};
    for (const symbol of active) {
      try {
        tickersBySymbol[symbol] = await prices.get(symbol);
      } catch {
        // A symbol that expired between the listing and the read is skipped.
      }
    }

    const opportunities = findArbitrageOpportunities(tickersBySymbol, cfg, minProfit, amount, Date.now(), { minProfitToman });
    const lastUpdate = await prices.lastUpdateRaw();

    reply.headers({ 'cache-control': NO_CACHE, pragma: 'no-cache', expires: '0' });
    return {
      opportunities,
      count: opportunities.length,
      active_symbols: active,
      timestamp: goLocalTimestamp(),
      // Go's zero time when the bot has never published, as before.
      last_update: lastUpdate ? goTimestampInOwnZone(lastUpdate) : '0001-01-01 00:00:00',
      data_age: lastUpdate ? (Date.now() - Date.parse(lastUpdate)) / 1000 : null,
    };
  });

  app.get('/balances', async (req, reply) => {
    const entries = await readBalanceEntries(redis);

    // Values an asset in Toman: IRT/TMN at face value, IRR (Rial) divided
    // down, anything else at its <ASSET>_IRT best ask when one is cached.
    const valueInIRT = async (asset, amount) => {
      if (asset === 'IRT' || asset === 'TMN') return amount;
      if (asset === 'IRR') return amount / 10;
      try {
        const { bestAsk } = await prices.bestBidAsk(`${asset}_IRT`);
        return bestAsk ? amount * bestAsk.BestAsk : null;
      } catch {
        return null;
      }
    };

    const providers = [];
    let grandTotal = 0;
    for (const entry of entries) {
      const pb = { provider: entry.provider, balances: [], total_irt: 0, updated_at: entry.updated_at };
      if (entry.error) {
        pb.error = entry.error;
        providers.push(pb);
        continue;
      }
      for (const b of entry.balances) {
        const total = b.Free + b.Locked;
        if (total === 0) continue;
        const value = await valueInIRT(b.Asset, total);
        pb.balances.push({ asset: b.Asset, free: b.Free, locked: b.Locked, total, value_irt: value });
        if (value !== null) pb.total_irt += value;
      }
      grandTotal += pb.total_irt;
      providers.push(pb);
    }

    reply.header('cache-control', NO_CACHE);
    return { providers, total_irt: grandTotal, timestamp: goLocalTimestamp() };
  });

  app.get('/debug/cache', async () => {
    const symbols = await prices.allSymbols();
    const details = {};
    for (const symbol of symbols) {
      try {
        details[symbol] = Object.keys(await prices.get(symbol));
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
    return { cached_symbols: symbols, details };
  });
}
