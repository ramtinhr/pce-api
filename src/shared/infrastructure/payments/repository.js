import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db.js';
import { httpError } from '../../domain/errors.js';

export const paymentView = (row) => ({
  id: row.id,
  provider: row.provider,
  amount: row.amount,
  platform_fee: row.platform_fee,
  net_amount: (BigInt(row.amount) - BigInt(row.platform_fee ?? 0)).toString(),
  status: row.status,
  url: row.status === 'pending' ? row.checkout_url : null,
  created_at: row.created_at,
});

export class PaymentRepository {
  constructor(pg) {
    this.pg = pg;
  }
  async claim(userId, amount, provider, key, returnUrl) {
    return withTransaction(this.pg, async (c) => {
      const user = (
        await c.query(
          'SELECT status FROM exchange.users WHERE id=$1 FOR UPDATE',
          [userId],
        )
      ).rows[0];
      if (user?.status !== 'active')
        throw httpError(403, 'active account required', {
          code: 'user_inactive',
        });
      const id = randomUUID();
      const callback = new URL(returnUrl);
      callback.searchParams.set('payment', id);
      const inserted = await c.query(
        `INSERT INTO public.marketbot_payments(id,user_id,amount,provider,request_key,return_url)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,request_key) DO NOTHING RETURNING id`,
        [id, userId, amount, provider, key, callback.href],
      );
      if (inserted.rows.length) {
        const count = (
          await c.query(
            "SELECT count(*) AS total FROM public.marketbot_payments WHERE user_id=$1 AND created_at>now()-interval '1 hour'",
            [userId],
          )
        ).rows[0].total;
        if (Number(count) > 20)
          throw httpError(429, 'too many new payments', {
            code: 'payment_rate_limit',
          });
      }
      const row = (
        await c.query(
          'SELECT *,amount::text FROM public.marketbot_payments WHERE user_id=$1 AND request_key=$2',
          [userId, key],
        )
      ).rows[0];
      if (row.amount !== amount || row.provider !== provider)
        throw httpError(
          409,
          'Idempotency-Key already used for another payment',
        );
      return row;
    });
  }
  async get(id, userId) {
    const row = (
      await this.pg.query(
        `SELECT *,amount::text FROM public.marketbot_payments WHERE id=$1
      AND ($2::uuid IS NULL OR user_id=$2)`,
        [id, userId ?? null],
      )
    ).rows[0];
    if (!row) throw httpError(404, 'payment not found', { code: 'not_found' });
    return row;
  }
  async list(userId) {
    return (
      await this.pg.query(
        'SELECT *,amount::text FROM public.marketbot_payments WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',
        [userId],
      )
    ).rows.map(paymentView);
  }
  async checkout(id, ref, url) {
    await this.pg.query(
      `UPDATE public.marketbot_payments SET provider_ref=$2,checkout_url=$3,status='pending',updated_at=now()
      WHERE id=$1 AND status='creating'`,
      [id, ref, url],
    );
  }
  async verified(id, status) {
    await this.pg.query(
      `UPDATE public.marketbot_payments SET status=$2,updated_at=now() WHERE id=$1 AND status='pending'`,
      [id, status],
    );
  }
  async paid(id) {
    await this.pg.query(
      "UPDATE public.marketbot_payments SET status='paid',updated_at=now() WHERE id=$1 AND status='verified'",
      [id],
    );
  }
  async due() {
    return (
      await this.pg.query(`SELECT id FROM public.marketbot_payments
      WHERE status IN ('creating','pending','verified') AND updated_at < now() - interval '1 minute'
      ORDER BY updated_at LIMIT 5`)
    ).rows;
  }
  async attempted(id) {
    await this.pg.query(
      'UPDATE public.marketbot_payments SET updated_at=now() WHERE id=$1',
      [id],
    );
  }
  async byReference(provider, ref) {
    return (
      await this.pg.query(
        'SELECT id FROM public.marketbot_payments WHERE provider=$1 AND provider_ref=$2',
        [provider, ref],
      )
    ).rows[0];
  }
}
