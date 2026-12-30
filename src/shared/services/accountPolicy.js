import { CRYPTO_ASSETS } from '../infrastructure/blockchain/assets.js';
import { httpError } from '../domain/errors.js';
import { customerTradingFees } from './tradingFees.js';

export const policyAssets = [...new Set(['IRT', 'USD', ...CRYPTO_ASSETS.map(({ asset }) => asset)])];

export async function accountPolicy(pg, userId) {
  const { rows } = await pg.query(
    `WITH tier AS MATERIALIZED (
       SELECT effective_group FROM public.marketbot_vip WHERE user_id=$1
     ), pairs AS (
       SELECT asset,operation FROM unnest($2::text[]) asset CROSS JOIN unnest(ARRAY['deposit','withdrawal']) operation
       UNION ALL SELECT '*','trade' UNION ALL SELECT '*','credit'
     )
     SELECT u.kyc_level, pairs.*, policy.* FROM pairs CROSS JOIN exchange.users u CROSS JOIN tier
     CROSS JOIN LATERAL public.marketbot_group_policy(u.id,operation,asset,tier.effective_group) policy
     WHERE u.id=$1 ORDER BY asset,operation`, [userId, policyAssets],
  );
  if (!rows.length) throw httpError(404, 'user not found');
  const trading = await customerTradingFees(pg, userId);
  const { rows: [vip] } = await pg.query(
    `SELECT manual_group,volume_irt,next_group,next_threshold_irt FROM public.marketbot_vip WHERE user_id=$1`, [userId],
  );
  const { rows: [risk] } = await pg.query(
    `SELECT CASE WHEN count(*) FILTER (WHERE limit_usdt_value IS NULL)>0 THEN 0
       ELSE trim_scale(greatest(0,2000-coalesce(sum(limit_usdt_value),0))) END AS remaining_usdt
     FROM public.marketbot_crypto_withdrawals WHERE user_id=$1 AND
       (status IN ('pending','processing') OR (status='paid' AND updated_at>now()-interval '24 hours'))`, [userId],
  );
  return {
    kyc_level: rows[0].kyc_level, trading, vip,
    rules: rows.map(({ kyc_level, ...rule }) => rule),
    crypto_withdrawal: { max_usdt: '200', daily_usdt: '2000', ...risk },
  };
}

export async function requireAccess(pg, userId, operation, asset = '*') {
  const { rows } = await pg.query(
    `SELECT enabled AND coalesce(daily_remaining,1)>0 AND coalesce(monthly_remaining,1)>0 AS enabled
     FROM public.marketbot_account_policy($1,$2,$3)`, [userId, operation, asset],
  );
  if (!rows[0]?.enabled) throw httpError(403, 'operation unavailable for this account', { code: 'account_restricted' });
}
