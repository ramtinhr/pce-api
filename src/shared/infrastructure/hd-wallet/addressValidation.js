import { hdNetwork } from './hdNetworks.js';
import { initWasm } from '@trustwallet/wallet-core';

let corePromise;
// Public-address encoding validation only; no key derivation or recovery.
export async function validateHdAddress(network, address) {
  const { coin } = hdNetwork(network);
  if (typeof address !== 'string' || address.length > 256) return false;
  const core = await (corePromise ??= initWasm());
  return core.AnyAddress.isValid(address, core.CoinType[coin]);
}
