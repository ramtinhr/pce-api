import { requireAccess } from './accountPolicy.js';
import { withTransaction } from '../infrastructure/db.js';
import { Wallets } from './auction-wallets.js';
import { httpError } from '../domain/errors.js';
import { amountString } from '../infrastructure/exchange.js';
import { normalizeAsset } from './wallets.js';

const columns = `id,user_id,credit_asset,trim_scale(requested_credit)::text AS requested_credit,
  collateral_asset,trim_scale(proposed_collateral)::text AS proposed_collateral,
  created_at,cancelled_at,closed_at,
  CASE WHEN cancelled_at IS NOT NULL THEN 'cancelled'
       WHEN closed_at IS NOT NULL THEN 'closed'
       WHEN EXISTS (SELECT 1 FROM public.marketbot_secured_credit_positions p WHERE p.request_id=r.id) THEN 'approved'
       ELSE 'pending' END AS status`;

export class SecuredCreditRequests {
  constructor(pg) {
    this.pg = pg;
    this.wallets = new Wallets(pg);
  }

  async list(userId = null, offset = 0) {
    const { rows } = await this.pg.query(
      `SELECT ${columns} FROM public.marketbot_secured_credit_requests r
       WHERE (($1::uuid IS NULL AND cancelled_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM public.marketbot_secured_credit_positions p WHERE p.request_id=r.id
       )) OR user_id=$1)
       ORDER BY created_at DESC,id LIMIT 51 OFFSET $2`,
      [userId, offset],
    );
    return { requests: rows.slice(0, 50), has_more: rows.length > 50 };
  }

  async submit(userId, body) {
    await requireAccess(this.pg, userId, 'credit');
    const requestedCredit = amountString(body?.requested_credit);
    const proposedCollateral = amountString(body?.proposed_collateral);
    if (!requestedCredit || !proposedCollateral)
      throw httpError(400, 'requested_credit and proposed_collateral must be positive decimal amounts');
    const creditAsset = normalizeAsset(body?.credit_asset);
    const collateralAsset = normalizeAsset(body?.collateral_asset);
    const { rows } = await this.pg.query(
      `INSERT INTO public.marketbot_secured_credit_requests AS r
       (user_id,credit_asset,requested_credit,collateral_asset,proposed_collateral)
       SELECT id,$2,$3,$4,$5 FROM exchange.users WHERE id=$1 AND status='active' AND NOT is_demo
       ON CONFLICT (user_id) WHERE cancelled_at IS NULL AND closed_at IS NULL DO NOTHING RETURNING ${columns}`,
      [userId, creditAsset, requestedCredit, collateralAsset, proposedCollateral],
    );
    if (!rows.length) throw httpError(409, 'an active real account with no pending or open credit agreement is required');
    return rows[0];
  }

  async cancel(userId, id) {
    return withTransaction(this.pg, async (c) => {
      const current = await this.#request(c, id, userId);
      if (current.status === 'approved' || current.status === 'closed')
        throw httpError(409, 'an approved credit agreement cannot be cancelled');
      const { rows } = await c.query(
        `UPDATE public.marketbot_secured_credit_requests r
         SET cancelled_at=COALESCE(cancelled_at,now()) WHERE id=$1 RETURNING ${columns}`, [id],
      );
      return rows[0];
    });
  }

  async #request(c, id, userId = null) {
    // Read the status in a separate statement after acquiring the row lock.
    const { rows } = await c.query(
      `SELECT id FROM public.marketbot_secured_credit_requests
       WHERE id=$1 AND ($2::uuid IS NULL OR user_id=$2) FOR UPDATE`, [id, userId],
    );
    if (!rows.length) throw httpError(404, 'credit request not found');
    return (await c.query(
      `SELECT ${columns} FROM public.marketbot_secured_credit_requests r WHERE id=$1`, [id],
    )).rows[0];
  }

  async balances(userId, { includeRequest = false } = {}) {
    const { rows: [row] } = await this.pg.query(
      `WITH current_request AS (
         SELECT ${columns} FROM public.marketbot_secured_credit_requests r
         WHERE user_id=$1 AND cancelled_at IS NULL AND closed_at IS NULL
       )
       SELECT r.*, trim_scale(w.remaining_amount)::text AS locked_collateral
       FROM current_request r
       LEFT JOIN public.marketbot_secured_credit_positions p ON p.request_id=r.id AND p.closed_at IS NULL
       LEFT JOIN public.marketbot_wallet_reservations w ON w.id=p.reservation_id`, [userId],
    );
    const { locked_collateral, ...request } = row ?? {};
    const approved = locked_collateral != null;
    return {
      request_id: approved ? request.id : null,
      collateral: approved ? [{ asset: request.collateral_asset, locked: locked_collateral }] : [],
      credit: approved ? [{ asset: request.credit_asset, approved_limit: request.requested_credit }] : [],
      ...(includeRequest ? { request: row ? request : null } : {}),
    };
  }

  async approve(id, actor) {
    return withTransaction(this.pg, async (c) => {
      const request = await this.#request(c, id);
      if (request.status === 'approved') return request;
      if (request.status !== 'pending') throw httpError(409, 'credit request is not pending');
      const { user_id, collateral_asset, proposed_collateral } = request;
      const active = await c.query(
        "SELECT id FROM exchange.users WHERE id=$1 AND status='active' AND NOT is_demo FOR SHARE",
        [user_id],
      );
      if (!active.rows.length) throw httpError(409, 'an active real account is required');
      await requireAccess(c, user_id, 'credit');
      await this.wallets.move(c, 'freeze', user_id, collateral_asset, proposed_collateral, {
        referenceType: 'credit_collateral', referenceId: id, actor, reason: 'Collateral pledged for secured credit',
      });
      const { rows: [reservation] } = await c.query(
        `INSERT INTO public.marketbot_wallet_reservations
          (wallet_id,purpose,reference_id,amount,remaining_amount,created_by)
         SELECT id,'credit_collateral',$3,$4,$4,$5 FROM exchange.wallets WHERE user_id=$1 AND asset=$2
         RETURNING id`,
        [user_id, collateral_asset, id, proposed_collateral, actor],
      );
      await c.query(
        `INSERT INTO public.marketbot_secured_credit_positions (request_id,reservation_id,opened_by)
         VALUES ($1,$2,$3)`, [id, reservation.id, actor],
      );
      return { ...request, status: 'approved' };
    });
  }

  async close(id, actor) {
    return withTransaction(this.pg, async (c) => {
      const request = await this.#request(c, id);
      if (request.status === 'closed') return request;
      if (request.status !== 'approved') throw httpError(409, 'credit agreement is not open');
      const { user_id, collateral_asset, proposed_collateral } = request;
      await c.query(
        `UPDATE public.marketbot_secured_credit_positions SET closed_by=$2,closed_at=now()
         WHERE request_id=$1`, [id, actor],
      );
      await this.wallets.move(c, 'unfreeze', user_id, collateral_asset, proposed_collateral, {
        referenceType: 'credit_collateral', referenceId: id, actor, reason: 'Collateral released on credit closure',
      });
      await c.query(
        `UPDATE public.marketbot_wallet_reservations w
         SET released_amount=w.remaining_amount, remaining_amount=0, updated_at=now()
         FROM public.marketbot_secured_credit_positions p WHERE p.request_id=$1 AND w.id=p.reservation_id`, [id],
      );
      const { rows } = await c.query(
        `UPDATE public.marketbot_secured_credit_requests r SET closed_at=now() WHERE id=$1 RETURNING ${columns}`, [id],
      );
      return rows[0];
    });
  }
}
