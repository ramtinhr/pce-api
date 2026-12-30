import { assessLedger } from '../services/ledgerAudit.js';
import { lane, open, smsTables } from './store.js';

export function processor({ jobs, secret, sms, settle, payments, wallets }) {
  const pg = jobs.pg;
  async function deliver(job) {
    const table = smsTables[job.kind];
    const {
      rows: [challenge],
    } = await pg.query(
      `SELECT phone,consumed_at,expires_at<=clock_timestamp()+interval '2 seconds' AS expired
   FROM public.${table} WHERE id=$1`,
      [job.reference],
    );
    if (!challenge || challenge.expired) return jobs.finish(job, 'expired');
    if (challenge.consumed_at) return jobs.finish(job, 'cancelled', { error: 'superseded' });
    const providers = sms[table === 'marketbot_customer_challenges' ? 'login' : 'financial'];
    const sender = providers[(job.attempts - 1) % providers.length];
    job.provider = sender?.name;
    if (!sender) throw Error('missing provider');
    await sender.client.sendCode(challenge.phone, open(job.payload, secret, job.reference));
    return jobs.finish(job, 'completed', { provider: sender.name });
  }
  async function payment(job) {
    const { payment } = await payments.confirm(null, job.reference);
    if (['creating', 'pending', 'verified'].includes(payment.status)) {
      // Waiting for the customer or provider is not a failed execution.
      if (Date.now() - Date.parse(payment.created_at) > 86400000 && payment.status !== 'verified')
        return jobs.finish(job, 'failed', { error: 'payment_unresolved' });
      return jobs.finish(job, 'waiting', { delay: 60 });
    }
    return jobs.finish(job, payment.status === 'paid' ? 'completed' : 'cancelled', {
      error: payment.status === 'paid' ? null : 'payment_' + payment.status,
    });
  }
  return async (id, queue) => {
    const job = await jobs.claim(id, queue);
    if (!job) return;
    try {
      if (queue === 'sms') return await deliver(job);
      if (job.kind === 'payment') return await payment(job);
      if (job.kind === 'credit') {
        const { userId, asset, body, actor } = job.payload;
        await wallets.credit(userId, asset, body, actor, 'admin-credit:' + job.id);
      } else if (job.kind === 'withdrawal') await settle(job);
      else if (job.kind === 'ledger_audit') {
        const audit = await assessLedger(pg, { sampleLimit: 0 });
        if (audit.has_findings) return await jobs.finish(job, 'failed', { error: 'ledger_findings' });
      } else if (job.kind === 'cleanup') await jobs.cleanup();
      else throw Error('unsupported job');
      await jobs.finish(job, 'completed');
    } catch (err) {
      const isSms = lane(job.kind) === 'sms';
      const permanent = !isSms && [400, 403, 404, 409, 422].includes(err.statusCode);
      const retry = !permanent && job.failures + 1 < job.max_attempts;
      const error = isSms ? 'sms_delivery_failed' : permanent ? 'review_required' : job.kind + '_failed';
      if (isSms && !retry)
        await pg.query(
          `UPDATE public.${smsTables[job.kind]} SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL`,
          [job.reference],
        );
      await jobs.finish(job, retry ? 'retrying' : 'failed', {
        error,
        provider: job.provider,
        delay: retry ? Math.min(300, 2 ** Math.min(job.failures + 1, 9)) : 0,
      });
    }
  };
}
