import { transactionId } from '../infrastructure/blockchain/assets.js';
import { validatePreparedPayout } from '../infrastructure/blockchain/payoutPolicy.js';
import { CryptoPayoutRepository } from '../repositories/cryptoPayouts.js';

/** Restart-safe dispatcher. Custody stores signed bytes; this service stores their identity. */
export class CryptoPayouts {
  constructor({ pg, funding, signer, log = console, repository = new CryptoPayoutRepository(pg) }) {
    Object.assign(this, { funding, signer, log, repository });
  }
  async runOnce() {
    let job = await this.repository.claim();
    if (!job) return false;
    try {
      const w = await this.repository.withdrawal(job.withdrawal_id);
      if (w?.status === 'paid' && w.payout_tx_id === job.tx_id) {
        await this.repository.save(job, 'confirmed', { release: true });
        return true;
      }
      if (w?.status !== 'processing') throw Object.assign(new Error('Withdrawal is not processing'), { permanent: true });
      if (job.state === 'queued') {
        // Repeating prepare uses exactly the same immutable intent, even after a crash.
        const prepared = await this.signer.prepare(job.intent);
        validatePreparedPayout(job.intent, prepared);
        let txId;
        try { txId = transactionId(job.intent.network, prepared.txId); }
        catch { throw Object.assign(new Error('Signer returned an invalid transaction ID'), { permanent: true }); }
        job = await this.repository.save(job, 'prepared', { txId });
      }
      if (job.state === 'prepared') {
        const sent = await this.signer.broadcast(job.intent, job.tx_id);
        if (sent?.txId !== job.tx_id) throw Object.assign(new Error('Broadcast transaction ID mismatch'), { permanent: true });
        job = await this.repository.save(job, 'broadcast');
      }
      // Independent existing chain verification is the only authority for settlement.
      await this.funding.review(w.id, 'paid', {
        revision: w.revision, reason: 'automated payout confirmed by independent nodes', tx_id: job.tx_id,
      }, 'system:crypto-payout', `crypto-payout:${job.settlement_key}`, { payoutId: job.withdrawal_id });
      await this.repository.save(job, 'confirmed', { release: true });
    } catch (err) {
      const permanent = err.permanent === true || err.statusCode === 422;
      // Error text from custody/nodes may contain sensitive payloads. Persist codes only.
      const code = permanent ? 'payout_requires_reconciliation' : 'payout_retry_pending';
      await this.repository.save(job, permanent ? 'attention' : job.state, {
        error: code, delay: Math.min(3600, 15 * 2 ** Math.min(job.attempts, 8)), release: true,
      });
      this.log.warn({ withdrawal_id: job.withdrawal_id, code }, 'crypto payout incomplete');
    }
    return true;
  }
}
