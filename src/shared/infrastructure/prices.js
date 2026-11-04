// Reads the price snapshots the bot publishes to Redis
// (marketbot/internal/pricecache/redis_cache.go). Ticker fields are the Go
// struct's own names - BestBid, BestAsk, BidSize, AskSize, Timestamp - since
// domain.Ticker carries no JSON tags.

const KEY_PREFIX = 'marketbot:prices:';
const SYMBOL_SET_KEY = `${KEY_PREFIX}symbols`;
const LAST_UPDATE_KEY = `${KEY_PREFIX}last_update`;

// The bot writes snapshots with this TTL, so anything still readable is within
// it; staleness is judged against it for every venue, exactly as the Go API's
// Redis reader did - this process cannot see each venue's polling cadence.
export const SNAPSHOT_TTL_MS = 30_000;

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 404;
  }
}

export function isStale(ticker, now = Date.now()) {
  const t = Date.parse(ticker?.Timestamp);
  return !Number.isFinite(t) || now - t > SNAPSHOT_TTL_MS;
}

export class PriceReader {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {() => Promise<string[]|null>} tradedSymbols bot-published list, null when unknown
   */
  constructor(redis, tradedSymbols) {
    this.redis = redis;
    this.tradedSymbols = tradedSymbols;
  }

  /** Every provider's ticker for one symbol, keyed by provider code. */
  async get(symbol) {
    const raw = await this.redis.get(KEY_PREFIX + symbol);
    if (raw === null) throw new NotFoundError(`symbol ${symbol} not found in cache`);
    let snap;
    try {
      snap = JSON.parse(raw);
    } catch (err) {
      throw new Error(`failed to parse ${symbol} snapshot: ${err.message}`);
    }
    if (!snap.tickers || Object.keys(snap.tickers).length === 0) {
      throw new NotFoundError(`no data for symbol ${symbol}`);
    }
    return snap.tickers;
  }

  /** Highest bid and lowest ask across all venues, stale ones included. */
  async bestBidAsk(symbol) {
    const tickers = await this.get(symbol);
    let bestBid = null;
    let bestAsk = null;
    for (const t of Object.values(tickers)) {
      if (bestBid === null || t.BestBid > bestBid.BestBid) bestBid = t;
      if (bestAsk === null || t.BestAsk < bestAsk.BestAsk) bestAsk = t;
    }
    return { bestBid, bestAsk };
  }

  async allSymbols() {
    return this.redis.smembers(SYMBOL_SET_KEY);
  }

  /**
   * Traded symbols Redis holds a quote for, sorted - callers read element 0 as
   * the default pair. The symbol set outlives a pair being dropped from the
   * bot, so it is filtered to what the bot says it trades when that is known.
   */
  async activeSymbols() {
    const [symbols, traded] = await Promise.all([this.allSymbols(), this.tradedSymbols()]);
    const allowed = traded ? new Set(traded) : null;
    return symbols.filter((s) => !allowed || allowed.has(s)).sort();
  }

  /** When the bot last published, as the raw string it wrote, or null. */
  async lastUpdateRaw() {
    const raw = await this.redis.get(LAST_UPDATE_KEY);
    return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
  }
}
