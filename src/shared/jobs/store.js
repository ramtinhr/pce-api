import { randomUUID, randomBytes, createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { httpError } from '../domain/errors.js';
import { isUUID } from '../infrastructure/exchange.js';

export const smsTables = {
  login: 'marketbot_customer_challenges',
  signup: 'marketbot_customer_challenges',
  guest_otp: 'cash_guest_challenges',
  withdrawal_otp: 'marketbot_withdrawal_challenges',
  pickup_otp: 'marketbot_withdrawal_challenges',
  sale_otp: 'marketbot_withdrawal_challenges',
};
export function lane(kind) {
  if (Object.hasOwn(smsTables, kind)) return 'sms';
  return ['cleanup', 'ledger_audit'].includes(kind) ? 'maintenance' : 'finance';
}
function key(secret, reference) {
  if (!secret || secret.length < 32) throw Error('Missing SMS secret');
  return hkdfSync('sha256', secret, reference, 'pce-otp-delivery-v1', 32);
}
export function seal(code, secret, reference) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret, reference), iv);
  const data = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
export function open(payload, secret, reference) {
  const bytes = Buffer.from(payload, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key(secret, reference), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
}

export class Jobs {
  constructor(pg) {
    this.pg = pg;
  }
  async enqueue(db, kind, reference, { payload = null, ttl = null, actor = null, delay = 0 } = {}) {
    const res = await db.query(
      `INSERT INTO public.api_jobs(kind,reference,payload,expires_at,max_attempts,actor,run_at)
   VALUES($1,$2,$3,now()+$4::int*interval '1 second',$5,$6,now()+$7::int*interval '1 second')
   ON CONFLICT(kind,reference) DO NOTHING RETURNING id`,
      [kind, reference, JSON.stringify(payload), ttl, lane(kind) === 'sms' ? 3 : 7, actor, delay],
    );
    return res.rows[0]?.id;
  }
  async payment(id, fromWebhook = false) {
    // A late authenticated notification can wake an unresolved charge. Customer
    // polling must not bypass provider backoff or revive a failed ledger job.
    await this.pg.query(
      `INSERT INTO public.api_jobs AS j(kind,reference,max_attempts)
    VALUES ('payment',$1,7) ON CONFLICT(kind,reference) DO UPDATE SET
    run_at=now(),updated_at=now(),state='waiting',error_code=NULL,failures=0
    WHERE (j.state='waiting' AND j.run_at>now() AND ($2 OR j.updated_at<now()-interval '10 seconds'))
      OR ($2 AND j.state='failed' AND j.error_code IN ('payment_unresolved','payment_failed'))`,
      [id, fromWebhook],
    );
  }
  async due() {
    await this.pg
      .query(`UPDATE public.api_jobs SET state='expired',payload=NULL,updated_at=now(),error_code='otp_expired'
    WHERE state IN ('waiting','retrying') AND expires_at<=now()`);
    await this.pg
      .query(`UPDATE public.api_jobs SET state=CASE WHEN expires_at<=now() THEN 'expired' WHEN failures+1>=max_attempts THEN 'failed' ELSE 'retrying' END,
    payload=CASE WHEN expires_at IS NOT NULL AND (expires_at<=now() OR failures+1>=max_attempts) THEN NULL ELSE payload END,failures=failures+1,
    lease=NULL,lease_until=NULL,updated_at=now(),error_code='lease_expired',actor=NULL
    WHERE state='active' AND lease_until<now()`);
    // Backlogs in one lane cannot starve the other workers.
    return (
      await this.pg.query(`
    (SELECT id,kind,attempts FROM public.api_jobs WHERE state IN ('waiting','retrying') AND run_at<=now()
      AND expires_at IS NOT NULL ORDER BY CASE WHEN kind IN ('login','signup') THEN 1 ELSE 0 END,run_at LIMIT 100)
    UNION ALL
    (SELECT id,kind,attempts FROM public.api_jobs WHERE state IN ('waiting','retrying') AND run_at<=now()
      AND kind IN ('payment','credit','withdrawal') ORDER BY run_at LIMIT 60)
    UNION ALL
    (SELECT id,kind,attempts FROM public.api_jobs WHERE state IN ('waiting','retrying') AND run_at<=now()
      AND kind IN ('cleanup','ledger_audit') ORDER BY run_at LIMIT 10)`)
    ).rows;
  }
  async claim(id, queue) {
    const kinds =
      queue === 'sms'
        ? Object.keys(smsTables)
        : queue === 'finance'
          ? ['payment', 'credit', 'withdrawal']
          : ['cleanup', 'ledger_audit'];
    return (
      await this.pg.query(
        `UPDATE public.api_jobs SET state='active',lease=$2,lease_until=now()+interval '2 minutes',
   attempts=attempts+1,updated_at=now(),error_code=NULL,provider=NULL,actor=NULL
   WHERE id=$1 AND kind=ANY($3::text[]) AND state IN ('waiting','retrying') AND run_at<=now()
    AND (expires_at IS NULL OR expires_at>now()) RETURNING *`,
        [id, randomUUID(), kinds],
      )
    ).rows[0];
  }
  async finish(job, state, { error = null, delay = 0, provider = null } = {}) {
    const res = await this.pg.query(
      `UPDATE public.api_jobs SET state=$3,error_code=$4,provider=$5,lease=NULL,lease_until=NULL,
     run_at=now()+$6::int*interval '1 second',updated_at=now(),failures=CASE WHEN $3='retrying' THEN failures+1 WHEN $3='waiting' THEN 0 ELSE failures END,
     payload=CASE WHEN $3 IN ('completed','expired','cancelled') OR ($3='failed' AND expires_at IS NOT NULL) THEN NULL ELSE payload END
     WHERE id=$1 AND lease=$2 AND state='active' RETURNING id`,
      [job.id, job.lease, state, error, provider, delay],
    );
    return !!res.rows.length;
  }
  async retry(id, actor) {
    if (!isUUID(id)) throw httpError(400, 'invalid job id');
    const res = await this.pg.query(
      `UPDATE public.api_jobs SET state='waiting',run_at=now(),updated_at=now(),
    max_attempts=3,failures=0,error_code=NULL,actor=$2 WHERE id=$1 AND state='failed'
    AND kind IN ('payment','credit','withdrawal','cleanup','ledger_audit') RETURNING id`,
      [id, actor],
    );
    if (!res.rows.length) throw httpError(409, 'job cannot be retried');
    return res.rows[0];
  }
  async schedule() {
    // Recover existing in-flight checkouts and any missed webhooks after a restart.
    await this.pg.query(`INSERT INTO public.api_jobs(kind,reference,max_attempts)
    SELECT 'payment',p.id,7 FROM public.marketbot_payments p
    WHERE p.status IN ('creating','pending','verified') AND p.updated_at<now()-interval '1 minute'
    AND NOT EXISTS(SELECT FROM public.api_jobs j WHERE j.kind='payment' AND j.reference=p.id)
    ORDER BY p.updated_at LIMIT 100 ON CONFLICT DO NOTHING`);
    await this.pg.query(`INSERT INTO public.api_jobs(kind,reference,max_attempts)
     VALUES('ledger_audit',md5((now() AT TIME ZONE 'UTC')::date::text)::uuid,3) ON CONFLICT DO NOTHING`);
    await this.pg.query(`INSERT INTO public.api_jobs(kind,reference,max_attempts)
     VALUES('cleanup',md5(date_trunc('hour',now() AT TIME ZONE 'UTC')::text)::uuid,4) ON CONFLICT DO NOTHING`);
  }
  async cleanup() {
    for (const table of new Set(Object.values(smsTables)))
      await this.pg.query(`DELETE FROM public.${table} WHERE created_at<now()-interval '1 day'`);
    await this.pg.query("DELETE FROM public.api_job_workers WHERE seen_at<now()-interval '1 day'");
    await this.pg
      .query(`DELETE FROM public.api_jobs WHERE state IN ('completed','expired','cancelled','failed')
     AND ((expires_at IS NOT NULL AND updated_at<now()-interval '7 days') OR
          (state<>'failed' AND updated_at<now()-interval '90 days'))`);
  }
}
