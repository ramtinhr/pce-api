import { httpError } from '../domain/errors.js';
import { amountString } from '../infrastructure/exchange.js';
import { normalizeAsset } from './wallets.js';

const columns = `id,user_id,credit_asset,trim_scale(requested_credit)::text AS requested_credit,
  collateral_asset,trim_scale(proposed_collateral)::text AS proposed_collateral,
  created_at,cancelled_at,
  CASE WHEN cancelled_at IS NULL THEN 'pending' ELSE 'cancelled' END AS status`;

export class SecuredCreditRequests {
  constructor(pg) {
    this.pg = pg;
  }

  async list(userId = null, offset = 0) {
    const { rows } = await this.pg.query(
      `SELECT ${columns} FROM public.marketbot_secured_credit_requests
       WHERE (($1::uuid IS NULL AND cancelled_at IS NULL) OR user_id=$1)
       ORDER BY created_at DESC,id LIMIT 51 OFFSET $2`,
      [userId, offset],
    );
    return { requests: rows.slice(0, 50), has_more: rows.length > 50 };
  }

  async submit(userId, body) {
    const requestedCredit = amountString(body?.requested_credit);
    const proposedCollateral = amountString(body?.proposed_collateral);
    if (!requestedCredit || !proposedCollateral)
      throw httpError(400, 'requested_credit and proposed_collateral must be positive decimal amounts');
    const creditAsset = normalizeAsset(body?.credit_asset);
    const collateralAsset = normalizeAsset(body?.collateral_asset);
    const { rows } = await this.pg.query(
      `INSERT INTO public.marketbot_secured_credit_requests
       (user_id,credit_asset,requested_credit,collateral_asset,proposed_collateral)
       SELECT id,$2,$3,$4,$5 FROM exchange.users WHERE id=$1 AND status='active' AND NOT is_demo
       ON CONFLICT (user_id) WHERE cancelled_at IS NULL DO NOTHING RETURNING ${columns}`,
      [userId, creditAsset, requestedCredit, collateralAsset, proposedCollateral],
    );
    if (!rows.length) throw httpError(409, 'an active real account with no pending request is required');
    return rows[0];
  }

  async cancel(userId, id) {
    const { rows } = await this.pg.query(
      `UPDATE public.marketbot_secured_credit_requests
       SET cancelled_at=COALESCE(cancelled_at,now()) WHERE user_id=$1 AND id=$2 RETURNING ${columns}`,
      [userId, id],
    );
    if (!rows.length) throw httpError(404, 'credit request not found');
    return rows[0];
  }
}
