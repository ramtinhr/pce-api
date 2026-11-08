import { httpError } from '../../domain/errors.js';

// A symbol is never evidence of a token's identity. Contracts and decimals are pinned.
export const CRYPTO_ASSETS = Object.freeze([
  { asset: 'USDT', network: 'BEP20', decimals: 18, contract: '0x55d398326f99059ff775485246999027b3197955' },
  { asset: 'USDT', network: 'TRC20', decimals: 6, contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
  { asset: 'BTC', network: 'BTC', decimals: 8 },
  { asset: 'TRX', network: 'TRC20', decimals: 6 },
  { asset: 'ETH', network: 'ERC20', decimals: 18 },
  { asset: 'BNB', network: 'BEP20', decimals: 18 },
  { asset: 'DOGE', network: 'DOGE', decimals: 8 },
  { asset: 'SOL', network: 'SOL', decimals: 9 },
  { asset: 'XRP', network: 'XRP', decimals: 6 },
  { asset: 'ADA', network: 'ADA', decimals: 6 },
  { asset: 'USDC', network: 'ERC20', decimals: 6, contract: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  { asset: 'SHIB', network: 'ERC20', decimals: 18, contract: '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce' },
].map(Object.freeze));
export const CONFIRMATIONS = Object.freeze({ BTC: 6, DOGE: 60, ERC20: 64, BEP20: 30, TRC20: 20, SOL: 1, XRP: 1, ADA: 2160 });
export function cryptoAsset(asset, network) {
  const found = CRYPTO_ASSETS.find(a => a.asset === asset && a.network === network);
  if (!found) throw httpError(400, 'unsupported asset/network');
  return found;
}
export function transactionId(network, value) {
  const re = network === 'SOL' ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : ['ERC20','BEP20'].includes(network) ? /^0x[0-9a-fA-F]{64}$/ : /^[0-9a-fA-F]{64}$/;
  if (typeof value !== 'string' || !re.test(value)) throw httpError(400, 'invalid transaction ID');
  return network === 'SOL' ? value : network === 'XRP' ? value.toUpperCase() : value.toLowerCase();
}
export function unitsToAmount(units, decimals) {
  if (!/^\d+$/.test(String(units))) throw httpError(422, 'invalid blockchain amount');
  const n = BigInt(units);
  const digits = n.toString().padStart(decimals + 1, '0');
  const amount = decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`.replace(/\.?0+$/, '') : digits;
  if (n <= 0n || amount.split('.')[0].length > 18) throw httpError(422, 'amount outside ledger limits');
  return amount;
}
export function amountToUnits(amount, decimals) {
  if (typeof amount !== 'string' || !/^\d{1,18}(\.\d{1,18})?$/.test(amount)) throw httpError(400, 'amount must be a positive decimal string');
  const [whole, fraction = ''] = amount.split('.');
  if (fraction.length > decimals) throw httpError(400, 'amount exceeds asset precision');
  const n = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (n <= 0n) throw httpError(400, 'amount must be positive');
  return n.toString();
}
