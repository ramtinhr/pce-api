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

// Toman under its other names, and what one unit of each is in Toman.
const TOMAN_UNITS = { IRT: 1, TMN: 1, IRR: 0.1 };

/**
 * One venue's free balance of one asset, in that asset's unit (Toman for IRT
 * and its other names), or null when the venue has no readable cached balance.
 * A readable balance that lists no such asset is 0.
 */
export function freeBalanceOf(entries, provider, asset) {
  const entry = entries.find((e) => String(e.provider).toLowerCase() === String(provider).toLowerCase());
  if (!entry || entry.error) return null;
  const want = String(asset).toUpperCase();
  const names = want in TOMAN_UNITS ? Object.keys(TOMAN_UNITS) : [want];
  for (const name of names) {
    const b = findBalance(entry.balances ?? [], name);
    if (b) return (Number(b.Free) || 0) * (TOMAN_UNITS[name] ?? 1);
  }
  return 0;
}

/**
 * The bot's real money, per asset, summed across every exchange whose cached
 * balance is readable - what the market page trades against in live mode, in
 * place of a demo user's test funds. Each asset carries its per-venue split,
 * because an order is placed on one venue and is paid for from that venue's
 * wallet, not from the sum. `unavailable` lists venues whose balance could not
 * be read, so a total is never mistaken for complete when it is not.
 */
export function realBalances(entries) {
  const byAsset = new Map();
  const unavailable = [];
  for (const entry of entries) {
    if (entry.error) {
      unavailable.push(entry.provider);
      continue;
    }
    for (const b of entry.balances ?? []) {
      let asset = String(b.Asset ?? '').toUpperCase();
      let factor = 1;
      if (asset in TOMAN_UNITS) {
        factor = TOMAN_UNITS[asset];
        asset = 'IRT';
      }
      const available = (Number(b.Free) || 0) * factor;
      const locked = (Number(b.Locked) || 0) * factor;
      if (!available && !locked) continue;
      const row = byAsset.get(asset) ?? { asset, available: 0, locked: 0, venues: [] };
      row.available += available;
      row.locked += locked;
      row.venues.push({ provider: entry.provider, available, locked });
      byAsset.set(asset, row);
    }
  }
  const balances = [...byAsset.values()].sort((a, b) => a.asset.localeCompare(b.asset));
  return { balances, unavailable: unavailable.sort() };
}
