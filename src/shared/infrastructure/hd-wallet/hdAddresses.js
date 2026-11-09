import { withTransaction } from '../db.js';
import { hdNetwork, walletIdentity, HD_SCHEME } from './hdNetworks.js';
import { validateHdAddress } from './addressValidation.js';

// The callback is a trusted wallet-process client, never supplied by HTTP input.
export async function allocateHdAddress(pool, { walletId, network, ownerId }, derive) {
  walletIdentity(walletId);
  hdNetwork(network);
  if (typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 128) throw new Error('Invalid owner identity');
  return withTransaction(pool, async c => {
    await c.query("SET LOCAL lock_timeout = '5s'");
    await c.query("SET LOCAL statement_timeout = '15s'");
    const wallet = (await c.query('SELECT * FROM public.marketbot_hd_wallets WHERE id=$1 FOR UPDATE', [walletId])).rows[0];
    if (!wallet?.enabled || wallet.scheme !== HD_SCHEME || !wallet.identity_address) throw new Error('HD wallet is not verified and enabled');
    const existing = await c.query('SELECT * FROM public.marketbot_hd_addresses WHERE wallet_id=$1 AND network=$2 AND owner_id=$3', [walletId, network, ownerId]);
    if (existing.rows.length) return existing.rows[0];
    await c.query('INSERT INTO public.marketbot_hd_counters(wallet_id,network,next_index) VALUES($1,$2,0) ON CONFLICT DO NOTHING', [walletId,network]);
    const row = (await c.query('UPDATE public.marketbot_hd_counters SET next_index=next_index+1 WHERE wallet_id=$1 AND network=$2 AND next_index<2147483648 RETURNING next_index-1 AS child_index', [walletId,network])).rows[0];
    if (!row) throw new Error('HD address index exhausted');
    const index = Number(row.child_index);
    const { path } = hdNetwork(network,index);
    const result = await derive({ walletId, network, index });
    if (result?.walletId !== walletId || result.scheme !== HD_SCHEME || result.identityAddress !== wallet.identity_address || result.network !== network || result.index !== index || result.path !== path || !await validateHdAddress(network,result.address)) throw new Error('Invalid derivation response');
    return (await c.query('INSERT INTO public.marketbot_hd_addresses(wallet_id,network,owner_id,child_index,derivation_path,address) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [walletId,network,ownerId,index,path,result.address])).rows[0];
  });
}
