// Reads the balance entries the bot caches in Redis
// (marketbot/internal/balancecache). Entry JSON is {provider, balances, error,
// updated_at}; each balance is the Go struct's own field names - Asset, Free,
// Locked - since provider.Balance carries no JSON tags.

const KEY_PREFIX = 'marketbot:balances:';

/** Every provider's cached balance entry, sorted by provider code. */
export async function readBalanceEntries(redis) {
  const keys = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');

  if (keys.length === 0) return [];
  const values = await redis.mget(keys);

  const entries = [];
  for (const raw of values) {
    if (raw === null) continue; // expired between SCAN and MGET
    try {
      const entry = JSON.parse(raw);
      entry.balances ??= [];
      entries.push(entry);
    } catch {
      // A malformed entry is skipped, as the Go reader did.
    }
  }
  return entries.sort((a, b) => a.provider.localeCompare(b.provider));
}

export function findBalance(balances, asset) {
  const want = asset.toUpperCase();
  return balances.find((b) => String(b.Asset).toUpperCase() === want) ?? null;
}
