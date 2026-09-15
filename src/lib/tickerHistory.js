// Bucketing for the statistics page's price charts - a port of the Go
// handler's bucketWidth, so a range is served at a drawable number of points.

export const HISTORY_RANGES = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 24 * 3600,
  all: 0, // from the oldest row there is
};

export const DEFAULT_HISTORY_RANGE = '6h';
export const MAX_BUCKETS_PER_SERIES = 600;

const STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

/**
 * Aggregation width in seconds: under MAX_BUCKETS_PER_SERIES, never narrower
 * than the recording interval, snapped up to a round step so bucket boundaries
 * don't jitter between refreshes.
 */
export function bucketWidthSeconds(spanSeconds, recordIntervalSeconds) {
  const floor = recordIntervalSeconds > 0 ? recordIntervalSeconds : 10;
  const needed = Math.max(Math.ceil(spanSeconds / MAX_BUCKETS_PER_SERIES), floor);
  return STEPS.find((s) => s >= needed) ?? 86400;
}
