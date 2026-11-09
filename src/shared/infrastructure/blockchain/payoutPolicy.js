import { amountToUnits, CRYPTO_ASSETS } from './assets.js';

// Fees are operator expenses, in the network's native smallest unit.
const feeAssets = {
  TRC20: ['TRX', 6, 'tron-resources'], ERC20: ['ETH', 18, 'gas'], BEP20: ['BNB', 18, 'gas'],
  BTC: ['BTC', 8, 'utxo'], DOGE: ['DOGE', 8, 'utxo'], SOL: ['SOL', 9, 'compute'],
  XRP: ['XRP', 6, 'reserve'], ADA: ['ADA', 6, 'utxo'],
};

export function validatePayoutSettings(settings = {}) {
  if (settings.payouts === undefined) return;
  const config = settings.payouts;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      typeof config.socketPath !== 'string' || !config.socketPath.startsWith('/') ||
      !config.networks || typeof config.networks !== 'object' || Array.isArray(config.networks)) {
    throw new Error('Payouts require an absolute private socketPath and network policies');
  }
  for (const [network, policy] of Object.entries(config.networks)) {
    if (!Object.hasOwn(feeAssets, network) || !policy || typeof policy !== 'object' ||
        typeof policy.maxFeeUnits !== 'string' || !/^[1-9]\d{0,29}$/.test(policy.maxFeeUnits) ||
        !Array.isArray(policy.assets) || !policy.assets.length ||
        policy.assets.some(asset => !CRYPTO_ASSETS.some(a => a.asset === asset && a.network === network))) {
      throw new Error(`Invalid payout policy for ${network}`);
    }
    // Explicit consent to burning TRX; otherwise wait for staked/delegated resources.
    if (network === 'TRC20' && typeof policy.allowTrxBurn !== 'boolean') {
      throw new Error('TRON payout policy requires allowTrxBurn');
    }
  }
}

export function payoutIntent(settings, withdrawal, asset) {
  const policy = settings.payouts?.networks?.[asset.network];
  if (!policy?.assets.includes(asset.asset)) return null;
  const [feeAsset, , resourceModel] = feeAssets[asset.network];
  return {
    version: 1, id: withdrawal.id, network: asset.network, asset: asset.asset,
    contract: asset.contract ?? null, decimals: asset.decimals,
    amountUnits: amountToUnits(withdrawal.amount, asset.decimals),
    destination: withdrawal.destination, destinationTag: withdrawal.destination_tag ?? null,
    feeAsset, resourceModel, maxFeeUnits: policy.maxFeeUnits,
    ...(asset.network === 'TRC20' ? { allowTrxBurn: policy.allowTrxBurn } : {}),
  };
}

export function validatePreparedPayout(intent, result) {
  if (!result || result.intentId !== intent.id || result.network !== intent.network ||
      typeof result.feeUnits !== 'string' || !/^\d{1,30}$/.test(result.feeUnits) ||
      BigInt(result.feeUnits) > BigInt(intent.maxFeeUnits)) {
    throw Object.assign(new Error('Signer returned an invalid intent or fee budget'), { permanent: true });
  }
  if (intent.network === 'TRC20' && (!result.resources ||
      !['energyUnits','bandwidthUnits','burnSun'].every(key =>
        typeof result.resources[key] === 'string' && /^\d{1,30}$/.test(result.resources[key])) ||
      BigInt(result.resources.burnSun) > BigInt(result.feeUnits) ||
      (!intent.allowTrxBurn && result.resources.burnSun !== '0'))) {
    throw Object.assign(new Error('TRON resources do not satisfy payout policy'), { permanent: true });
  }
}
