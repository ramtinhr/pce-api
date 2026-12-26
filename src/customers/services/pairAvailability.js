import { isStale, NotFoundError } from "../../shared/infrastructure/prices.js";
import { BotClient } from "../../shared/infrastructure/bot.js";
import { freeBalanceOf } from "../../shared/services/providerBalances.js";

// Positive decimal values, including JS scientific notation, rounded down.
// Compare capacity in base-asset atoms instead of floating-point order sizes.
function units(value, decimals = 18) {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) return 0n;
  const fraction = match[2] ?? "";
  const shift = decimals + Number(match[3] ?? 0) - fraction.length;
  const coefficient = BigInt(match[1] + fraction);
  return shift >= 0 ? coefficient * 10n ** BigInt(shift) : coefficient / 10n ** BigInt(-shift);
}
const SCALE = 10n ** 18n;
const ATOMS = 10n ** 8n;

// The exchange hedges on the customer's side. A venue must quote this
// exact symbol and hold the asset spent on that side. Redis expires balances.
export async function pairAvailability({ prices, redis, bot }, symbol, quantity) {
  const result = { symbol, can_buy: false, can_sell: false };
  const [base, quote] = symbol.split("_");
  let tickers;
  try {
    tickers = await prices.get(symbol);
  } catch (err) {
    if (err instanceof NotFoundError) return result;
    throw err;
  }
  const required = quantity === undefined ? null : units(quantity, 8);
  const cfg = required === null ? null : await bot.requireConfig();
  let buyCapacity = 0n, sellCapacity = 0n;
  const now = Date.now();
  const providers = Object.keys(tickers).filter((code) => {
    const ticker = tickers[code];
    return !isStale(ticker, now) && Date.parse(ticker.Timestamp) <= now + 5000;
  });
  if (!providers.length) return result;
  const rows = await redis.mget(
    providers.map((code) => "marketbot:balances:" + code),
  );
  for (const [i, code] of providers.entries()) {
    let entry;
    try {
      entry = JSON.parse(rows[i]);
    } catch {
      continue;
    }
    if (
      entry?.provider !== code ||
      entry.error ||
      !Array.isArray(entry.balances)
    )
      continue;
    const age = now - Date.parse(entry.updated_at);
    if (!Number.isFinite(age) || age > 40000 || age < -5000) continue;
    // A malformed balance must not prevent checking other assets or venues.
    entry.balances = entry.balances.filter(
      (row) =>
        typeof row?.Asset === "string" &&
        (typeof row.Free === "number" || typeof row.Free === "string"),
    );
    const funded = (asset) => {
      const free = freeBalanceOf([entry], code, asset);
      return Number.isFinite(free) && free > 0;
    };
    const { BestAsk, BestBid } = tickers[code];
    if (required === null) {
      result.can_buy ||= Number.isFinite(BestAsk) && BestAsk > 0 && funded(quote);
      result.can_sell ||= Number.isFinite(BestBid) && BestBid > 0 && funded(base);
    } else {
      const credit = cfg.providers?.find((p) => String(p.code).toLowerCase() === code.toLowerCase())?.credit ?? {};
      const spendable = (asset) => {
        const free = freeBalanceOf([entry], code, asset);
        if (!Number.isFinite(free)) return 0n;
        if (String(credit[asset]).toLowerCase() === "unlimited") return null;
        return units(Math.max(0, free + Math.max(0, Number(credit[asset]) || 0)));
      };
      const fee = BotClient.feeFor(cfg, code);
      if (Number.isFinite(BestAsk) && BestAsk > 0 && Number.isFinite(fee) && fee >= 0) {
        const quoteFunds = spendable(quote);
        // Round the fee-inclusive cost up so capacity is never overstated.
        const numerator = units(BestAsk) * (100n * SCALE + units(fee));
        const perUnit = (numerator + 100n * SCALE - 1n) / (100n * SCALE);
        if (perUnit > 0n) buyCapacity += quoteFunds === null ? required : quoteFunds * ATOMS / perUnit;
      }
      if (Number.isFinite(BestBid) && BestBid > 0) {
        const baseFunds = spendable(base);
        sellCapacity += baseFunds === null ? required : baseFunds * ATOMS / SCALE;
      }
      result.can_buy = required > 0n && buyCapacity >= required;
      result.can_sell = required > 0n && sellCapacity >= required;
    }
    if (result.can_buy && result.can_sell) break;
  }
  return result;
}
