import { validatePayoutSettings } from './payoutPolicy.js';
import { esplora, blockcypher, koios } from './publicAdapters.js';
import { readFileSync } from 'node:fs';
import { CONFIRMATIONS, unitsToAmount, transactionId } from './assets.js';
import { evm, tron, utxo, solana, xrp, cardano } from './adapters.js';
import { httpError } from '../../domain/errors.js';

const publicAdapters = { BTC: {esplora}, DOGE: {blockcypher}, ADA: {koios} };
function adapterFor(network,node) { return node.api ? publicAdapters[network]?.[node.api] : adapters[network]; }
const adapters = {ERC20:evm,BEP20:evm,TRC20:tron,BTC:utxo,DOGE:utxo,SOL:solana,XRP:xrp,ADA:cardano};
export function loadCryptoSettings(path = process.env.CRYPTO_CONFIG_FILE) {
  if (!path) return {};
  const settings = JSON.parse(readFileSync(path,'utf8'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid crypto configuration');
  for (const [network, value] of Object.entries(settings.networks ?? {})) {
    if (!Object.hasOwn(adapters,network) || !Array.isArray(value.nodes) || value.nodes.length !== 2) throw new Error('Each enabled network requires two independent nodes');
    if (['SOL','XRP'].includes(network) && value.minConfirmations !== undefined && value.minConfirmations !== 1) throw new Error('SOL and XRP use finalized/validated state; minConfirmations must be 1');
    for (const node of value.nodes) {
      if (node.minRequestIntervalMs !== undefined && (!Number.isSafeInteger(node.minRequestIntervalMs) || node.minRequestIntervalMs < 0 || node.minRequestIntervalMs > 5000)) throw new Error('Invalid public node rate limit interval');
      if (!adapterFor(network,node)) throw new Error('Unsupported blockchain provider API');
      const url = new URL(node.url);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) throw new Error('Blockchain nodes require HTTPS or local HTTP');
      if (url.username || url.password || url.hash || url.search) throw new Error('Use headers for node authentication, not URL credentials/query strings');
    }
    const hosts = value.nodes.map(node => new URL(node.url).hostname);
    if (hosts[0] === hosts[1]) throw new Error('Verification nodes must use different hosts');
    if (value.minConfirmations !== undefined && (!Number.isSafeInteger(value.minConfirmations) || value.minConfirmations < CONFIRMATIONS[network])) throw new Error('Confirmation threshold is below the network minimum');
  }
  validatePayoutSettings(settings);
  return settings;
}
export class BlockchainVerifier {
  constructor(settings = {}) { this.settings = settings; this.active = 0; }
  enabled(network) { return this.settings.networks?.[network]?.nodes?.length === 2; }
  async verify(asset, txId, address, tag) {
    const config = this.settings.networks?.[asset.network];
    if (!this.enabled(asset.network)) throw httpError(503, 'blockchain verification is not configured for this network');
    if (this.active >= 8) throw httpError(503, 'blockchain verification busy; retry later');
    transactionId(asset.network,txId);
    this.active++;
    try {
      const deadlineAt = Date.now()+25000;
      const results = await Promise.allSettled(config.nodes.map(node => adapterFor(asset.network,node)({...node,deadlineAt},asset,txId,address,Math.max(CONFIRMATIONS[asset.network],config.minConfirmations ?? 0),tag)));
      // Wait for both nodes even on failure: the concurrency bound covers all requests.
      const error = results.find(r => r.status === 'rejected');
      if (error) throw error.reason;
      const evidence = results.map(r => ({...r.value,transfers:[...r.value.transfers].sort((a,b) => a.index.localeCompare(b.index))}));
      const fingerprint = e => JSON.stringify({block_id:e.block_id,timestamp:e.timestamp,transfers:e.transfers});
      if (fingerprint(evidence[0]) !== fingerprint(evidence[1])) throw httpError(409, 'blockchain nodes disagree; retry verification later');
      const result = evidence[0];
      if (!result.block_id || !Number.isSafeInteger(result.timestamp) || result.timestamp <= 0 || result.timestamp > Date.now()/1000 + 120) throw httpError(422,'invalid block evidence');
      if (!result.transfers.length) throw httpError(422,'no transfer of the approved asset to the expected recipient');
      const indexes = new Set(result.transfers.map(t => t.index));
      if (indexes.size !== result.transfers.length) throw httpError(422,'duplicate transfer evidence');
      const units = result.transfers.reduce((sum,t) => sum+BigInt(t.units),0n).toString();
      return {...result,confirmations:Math.min(...evidence.map(e => e.confirmations)),units,amount:unitsToAmount(units,asset.decimals)};
    } finally { this.active--; }
  }
}
