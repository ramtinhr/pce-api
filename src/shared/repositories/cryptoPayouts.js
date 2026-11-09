import { randomUUID } from 'node:crypto';
import { withTransaction } from '../infrastructure/db.js';

export class CryptoPayoutRepository {
  constructor(pg) { this.pg = pg; }
  enqueue(client, withdrawal, intent) {
    return client.query(`INSERT INTO public.marketbot_crypto_payouts(withdrawal_id,intent)
      VALUES($1,$2)`, [withdrawal.id, JSON.stringify(intent)]);
  }
  async claim() {
    return withTransaction(this.pg, async c => {
      const job = (await c.query(`SELECT * FROM public.marketbot_crypto_payouts
        WHERE state IN ('queued','prepared','broadcast') AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
        ORDER BY next_attempt_at,withdrawal_id FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
      if (!job) return null;
      return (await c.query(`UPDATE public.marketbot_crypto_payouts SET lease_token=$2,
        lease_until=now()+interval '2 minutes',attempts=attempts+1,updated_at=now()
        WHERE withdrawal_id=$1 RETURNING *`, [job.withdrawal_id, randomUUID()])).rows[0];
    });
  }
  async save(job, state, { txId = job.tx_id, error = null, delay = 0, release = false } = {}) {
    const result = await this.pg.query(`UPDATE public.marketbot_crypto_payouts SET state=$3,tx_id=$4,
      last_error=$5,next_attempt_at=now()+$6*interval '1 second',updated_at=now(),
      lease_token=CASE WHEN $7 THEN NULL ELSE lease_token END,
      lease_until=CASE WHEN $7 THEN NULL ELSE lease_until END
      WHERE withdrawal_id=$1 AND lease_token=$2 RETURNING *`,
    [job.withdrawal_id, job.lease_token, state, txId, error, delay, release]);
    if (!result.rows[0]) throw new Error('Payout lease lost');
    return result.rows[0];
  }
  async withdrawal(id) {
    return (await this.pg.query(`SELECT *,trim_scale(amount)::text AS amount,updated_at::text AS revision
      FROM public.marketbot_crypto_withdrawals WHERE id=$1`, [id])).rows[0];
  }
}
