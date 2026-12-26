export function findBalance(balances, asset) {
  const want = asset.toUpperCase();
  return balances.find((b) => String(b.Asset).toUpperCase() === want) ?? null;
}

// Toman under its other names, and what one unit of each is in Toman.
export const TOMAN_UNITS = { IRT: 1, TMN: 1, IRR: 0.1 };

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
