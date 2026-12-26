import { config } from "../../config.js";

export const CANDLE_INTERVALS = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
};

// $1 symbol, $2 sampling step, $3 candle width, $4 from (epoch seconds).
// Candles start at $4, so one candle wider than the window is the whole
// window. The best bid and best ask are each the best across venues within
// one sampling step, as the engine's consolidated book would have them.
const midCandlesSQL = `
  WITH book AS (
    SELECT floor(extract(epoch FROM observed_at) / $2) * $2 AS at,
           MAX(best_bid) AS bid, MIN(best_ask) AS ask
    FROM ticker_snapshots
    WHERE symbol = $1 AND observed_at >= to_timestamp($4) AND best_bid > 0 AND best_ask > 0
    GROUP BY 1
  ), mids AS (
    SELECT at, floor((at - $4) / $3) * $3 + $4 AS bucket, (bid + ask) / 2 AS mid FROM book
  )
  SELECT bucket::bigint AS time,
         ((array_agg(mid ORDER BY at))[1])::float8 AS open,
         MAX(mid)::float8 AS high,
         MIN(mid)::float8 AS low,
         ((array_agg(mid ORDER BY at DESC))[1])::float8 AS close
  FROM mids GROUP BY bucket ORDER BY bucket`;

/** Traded volume per candle; none at all while the engine has not created its tables. */
async function tradeVolumes(pg, symbol, width, fromS) {
  try {
    const { rows } = await pg.query(
      `SELECT (floor((extract(epoch FROM executed_at) - $3) / $2) * $2 + $3)::bigint AS time,
              SUM(quantity)::float8 AS volume, SUM(price * quantity)::float8 AS quote_volume
       FROM exchange.trades WHERE symbol = $1 AND executed_at >= to_timestamp($3)
       GROUP BY 1`,
      [symbol, width, fromS],
    );
    return rows;
  } catch (err) {
    if (err.code === "42P01" || err.code === "3F000") return [];
    throw err;
  }
}

// Prices follow consolidated book midpoints even when there are no fills.
export async function marketCandles({ pg, bot }, symbol, interval, limit) {
  const width = CANDLE_INTERVALS[interval];
  const nowS = Math.floor(Date.now() / 1000);
  const fromS = (Math.floor(nowS / width) - limit + 1) * width;
  const dayS = nowS - 86400;
  // Venues are sampled at the recording interval; one consolidated book per step.
  const step =
    (await bot.config().catch(() => null))?.ticker_record_interval_s ||
    config.tickerHistoryIntervalSeconds ||
    10;

  const [candles, volumes, day, dayVolume] = await Promise.all([
    pg.query(midCandlesSQL, [symbol, step, width, fromS]),
    tradeVolumes(pg, symbol, width, fromS),
    pg.query(midCandlesSQL, [symbol, step, 86400 * 2, dayS]),
    tradeVolumes(pg, symbol, 86400 * 2, dayS),
  ]);

  const byTime = new Map(volumes.map((v) => [Number(v.time), v]));
  const rows = candles.rows.map((c) => {
    const v = byTime.get(Number(c.time));
    return {
      time: Number(c.time),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: v ? v.volume : 0,
      quote_volume: v ? v.quote_volume : 0,
    };
  });

  // One candle two days wide from 24h ago holds exactly the last 24 hours.
  const d = day.rows[0];
  const summary = d
    ? {
        open: d.open,
        high: d.high,
        low: d.low,
        close: d.close,
        change_pct: d.open ? ((d.close - d.open) / d.open) * 100 : 0,
        volume: dayVolume[0]?.volume ?? 0,
        quote_volume: dayVolume[0]?.quote_volume ?? 0,
      }
    : null;

  return { symbol, interval, bucket_seconds: width, candles: rows, summary };
}
