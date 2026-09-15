import { randomUUID } from 'node:crypto';

// The dashboard's two ways into the trading bot, both over Redis and both
// defined by marketbot/internal/botbridge. The keys below must match it.
const CONFIG_KEY = 'marketbot:bot:config';
const REQUEST_QUEUE_KEY = 'marketbot:rpc:requests';
const RESPONSE_KEY_PREFIX = 'marketbot:rpc:response:';

// Read on nearly every price request, and published only every 15 seconds.
const CONFIG_CACHE_MS = 5_000;

export class BotUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 503;
  }
}

export class BotClient {
  /** @param {import('ioredis').Redis} redis */
  constructor(redis) {
    this.redis = redis;
    this.cached = null;
    this.cachedAt = 0;
  }

  /**
   * The bot's published config - fees, trade-size constants, order limits,
   * providers - or null when no bot has published within the TTL.
   */
  async config() {
    if (this.cached && Date.now() - this.cachedAt < CONFIG_CACHE_MS) return this.cached;
    const raw = await this.redis.get(CONFIG_KEY);
    this.cached = raw ? JSON.parse(raw) : null;
    this.cachedAt = Date.now();
    return this.cached;
  }

  /** config(), or a 503 saying why there is none. */
  async requireConfig() {
    const cfg = await this.config();
    if (!cfg) {
      throw new BotUnavailableError('the trading bot has not published its config - is `marketbot serve` running?');
    }
    return cfg;
  }

  async tradedSymbols() {
    return (await this.config())?.traded_symbols ?? null;
  }

  /**
   * Fee percentage for a venue, resolved the way arbitrage.FeeFor does:
   * case-insensitive, and an unmapped venue is charged the default (the most
   * expensive rate) rather than nothing.
   */
  static feeFor(cfg, provider) {
    const fee = cfg.fees?.[String(provider).trim().toLowerCase()];
    return typeof fee === 'number' ? fee : cfg.default_fee_pct;
  }

  /**
   * Runs a job in the bot and waits for its answer. Used only for work that
   * needs a live exchange call with the bot's credentials.
   */
  async call(method, params, { timeoutMs = 30_000 } = {}) {
    await this.requireConfig();

    const id = randomUUID();
    const expiresAt = Date.now() + timeoutMs;
    const responseKey = RESPONSE_KEY_PREFIX + id;

    // Blocking pops hold their connection, so each call gets its own.
    const waiter = this.redis.duplicate();
    try {
      await this.redis.rpush(REQUEST_QUEUE_KEY, JSON.stringify({ id, method, params, expires_at: expiresAt }));
      const result = await waiter.blpop(responseKey, Math.max(1, Math.ceil(timeoutMs / 1000)));
      if (!result) {
        const err = new Error(`the trading bot did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`);
        err.statusCode = 504;
        throw err;
      }
      const response = JSON.parse(result[1]);
      if (!response.ok) {
        const err = new Error(response.error || `${method} failed`);
        err.statusCode = response.status || 500;
        throw err;
      }
      return response.data;
    } finally {
      waiter.disconnect();
    }
  }
}
