// Backing data for the statistics page: persisted top-of-book history and the
// sizing floors the executor is bound by.

import { reportingDb } from '../../../shared/infrastructure/db.js';
import { config } from '../../../config.js';
import { bucketWidthSeconds, DEFAULT_HISTORY_RANGE, HISTORY_RANGES } from '../../services/tickerHistory.js';
import { NO_CACHE, rfc3339 } from '../../../shared/utils/format.js';

const DEFAULT_SYMBOL = 'USDT_IRT';

/** @param {import('fastify').FastifyInstance} app */
export default async function statisticsRoutes(app) {
  const { bot } = app;
  const pg = reportingDb(app.pg);

  // The recording interval is the floor on bucket width. The bot publishes the
  // one it actually records at; the env value is only for a bot that isn't up.
  const recordInterval = async () => (await bot.config())?.ticker_record_interval_s || config.tickerHistoryIntervalSeconds;

  const emptyResponse = (symbol, range, interval) => {
    const now = rfc3339(new Date());
    return {
      symbol,
      range,
      from: now,
      to: now,
      bucket_seconds: interval,
      record_interval_s: interval,
      providers: [],
      series: [],
      total_samples: 0,
      empty: true,
    };
  };

  // Per-provider bid/ask series, bucketed server-side: a week at the recording
  // interval is more points than a line chart can draw.
  app.get('/ticker-history', async (req, reply) => {
    const range = String(req.query.range ?? '').trim().toLowerCase() || DEFAULT_HISTORY_RANGE;
    if (!(range in HISTORY_RANGES)) {
      return reply.code(400).send({ error: `unknown range "${range}"`, ranges: Object.keys(HISTORY_RANGES).sort() });
    }
    const symbol = String(req.query.symbol ?? '').trim() || DEFAULT_SYMBOL;
    const interval = await recordInterval();

    const baseParams = [symbol];
    let baseWhere = 'symbol = $1';
    const providers = String(req.query.providers ?? '')
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    if (providers.length) {
      baseParams.push(providers);
      baseWhere += ` AND LOWER(provider_code) = ANY($${baseParams.length}::text[])`;
    }

    const to = new Date();
    let from;
    if (HISTORY_RANGES[range] > 0) {
      from = new Date(to.getTime() - HISTORY_RANGES[range] * 1000);
    } else {
      const { rows } = await pg.query(`SELECT MIN(observed_at) AS oldest FROM ticker_snapshots WHERE ${baseWhere}`, baseParams);
      if (!rows[0].oldest) return emptyResponse(symbol, range, interval);
      from = rows[0].oldest;
    }

    const spanSeconds = (to - from) / 1000;
    if (spanSeconds <= 0) return emptyResponse(symbol, range, interval);

    const bucket = bucketWidthSeconds(spanSeconds, interval);
    const params = [...baseParams, bucket, from, to];
    const b = params.length - 2;
    const { rows } = await pg.query(
      `SELECT provider_code,
              to_timestamp(floor(extract(epoch from observed_at) / $${b}) * $${b}) AS bucket_at,
              AVG(best_bid) AS avg_bid,
              AVG(best_ask) AS avg_ask,
              MIN(best_bid) AS min_bid,
              MAX(best_ask) AS max_ask,
              AVG(bid_size) AS avg_bid_size,
              AVG(ask_size) AS avg_ask_size,
              COUNT(*) AS samples
       FROM ticker_snapshots
       WHERE ${baseWhere} AND observed_at >= $${b + 1} AND observed_at <= $${b + 2}
       GROUP BY provider_code, bucket_at
       ORDER BY bucket_at ASC`,
      params,
    );

    const byProvider = new Map();
    let totalSamples = 0;
    for (const r of rows) {
      totalSamples += r.samples;
      if (!byProvider.has(r.provider_code)) byProvider.set(r.provider_code, []);
      byProvider.get(r.provider_code).push({
        t: rfc3339(r.bucket_at),
        bid: r.avg_bid,
        ask: r.avg_ask,
        bid_low: r.min_bid,
        ask_high: r.max_ask,
        bid_size: r.avg_bid_size,
        ask_size: r.avg_ask_size,
        samples: r.samples,
      });
    }

    // Sorted by code so legend order - and so colour - is stable across reloads.
    const codes = [...byProvider.keys()].sort();
    reply.header('cache-control', NO_CACHE);
    return {
      symbol,
      range,
      from: rfc3339(from),
      to: rfc3339(to),
      bucket_seconds: bucket,
      record_interval_s: interval,
      providers: codes,
      series: codes.map((code) => ({ provider: code, points: byProvider.get(code) })),
      total_samples: totalSamples,
      // "The recorder has written nothing yet" vs. "this window is empty".
      empty: totalSamples === 0,
    };
  });

  // The executor's sizing floors for one pair, as the bot published them - so
  // the page can say which spreads are placeable without restating the rules.
  app.get('/order-limits', async (req, reply) => {
    const cfg = await bot.requireConfig();
    const symbol = req.query.symbol || DEFAULT_SYMBOL;
    const limits = cfg.order_limits?.[symbol] ?? [];

    // A trade needs both legs placeable, so the strictest venue that lists the
    // pair sets the floor; venues that don't list it are skipped.
    let strictest = 0;
    let strictestProvider = '';
    for (const l of limits) {
      if (l.tradable && l.min_order_qty > strictest) {
        strictest = l.min_order_qty;
        strictestProvider = l.provider;
      }
    }

    reply.header('cache-control', NO_CACHE);
    return {
      symbol,
      symbols: cfg.traded_symbols,
      providers: limits,
      trade_notional_toman: cfg.trade_notional_toman,
      min_trade_notional_toman: cfg.min_trade_notional_toman,
      max_real_notional_toman: cfg.max_real_notional_toman,
      trade_amount_usdt: cfg.trade_amount_usdt,
      min_profit_pct: cfg.min_profit_pct,
      default_fee_pct: cfg.default_fee_pct,
      strictest_min_order_qty: strictest,
      strictest_provider: strictestProvider,
    };
  });
}
