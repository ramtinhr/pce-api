import { hdNetwork } from './hdNetworks.js';
import { initWasm } from '@trustwallet/wallet-core';

let corePromise;
// Run only in a trusted key-management process. Never expose mnemonic inputs
// through an HTTP endpoint or serialize native wallet/key objects.
export async function deriveHdAddress({ mnemonic, passphrase = '', network, index = 0 }) {
  const { coin: coinName, path } = hdNetwork(network, index);
  const core = await (corePromise ??= initWasm());
  if (typeof mnemonic !== 'string' || !core.Mnemonic.isValid(mnemonic)) throw new Error('Invalid wallet mnemonic');
  if (typeof passphrase !== 'string') throw new Error('Invalid wallet passphrase');
  const coin = core.CoinType[coinName];
  let wallet, key;
  try {
    wallet = core.HDWallet.createWithMnemonic(mnemonic, passphrase);
    key = wallet.getKey(coin, path);
    const address = core.CoinTypeExt.deriveAddress(coin, key);
    if (!core.AnyAddress.isValid(address, coin)) throw new Error('Wallet address validation failed');
    return { network, index, path, address };
  } finally {
    key?.delete();
    wallet?.delete();
  }
}

export async function validateHdAddress(network, address) {
  const { coin } = hdNetwork(network);
  if (typeof address !== 'string' || address.length > 256) return false;
  const core = await (corePromise ??= initWasm());
  return core.AnyAddress.isValid(address, core.CoinType[coin]);
}
