export const HD_SCHEME = 'trust-core-mainnet-v1';
const definitions = Object.freeze({
  BTC: ['bitcoin', i => `m/84'/0'/0'/0/${i}`],
  DOGE: ['dogecoin', i => `m/44'/3'/0'/0/${i}`],
  ERC20: ['ethereum', i => `m/44'/60'/0'/0/${i}`],
  BEP20: ['smartChain', i => `m/44'/60'/0'/0/${i}`],
  TRC20: ['tron', i => `m/44'/195'/0'/0/${i}`],
  SOL: ['solana', i => `m/44'/501'/${i}'/0'`],
  XRP: ['xrp', i => `m/44'/144'/0'/0/${i}`],
  ADA: ['cardano', i => `m/1852'/1815'/${i}'/0/0`],
});
export function hdNetwork(network, index = 0) {
  if (!Object.hasOwn(definitions, network)) throw new Error('Unsupported HD wallet network');
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new Error('Invalid derivation index');
  const [coin, path] = definitions[network];
  return { coin, path: path(index) };
}
export function walletIdentity(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) throw new Error('Invalid wallet identity');
  return value;
}
