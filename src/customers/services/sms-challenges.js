import { seal } from '../../shared/jobs/store.js';
import crypto from 'node:crypto';
import { CustomerAuthRepository } from '../repositories/auth.js';
import { normalizePhone } from '../../shared/domain/identity.js';
import { httpError } from '../domain/errors.js';

/** SMS challenge delivery, signing and throttling, independent of session creation. */
export class SmsChallenges {
  constructor(
    pg,
    {
      secret = '',
      sms,
      ttlSeconds = 120,
      resendSeconds = 60,
      maxAttempts = 5,
      maxPerHour = 6,
      repository,
      jobs,
      jobKind,
    } = {},
  ) {
    this.repository = repository ?? new CustomerAuthRepository(pg);
    Object.assign(this, {
      secret,
      jobs,
      jobKind,
      sms,
      ttlSeconds,
      resendSeconds,
      maxAttempts,
      maxPerHour,
    });
  }
  get configured() {
    return this.secret.length >= 32 && Boolean(this.sms?.configured);
  }
  requireConfigured() {
    if (!this.configured)
      throw httpError(503, 'not_configured', 'customer SMS authentication is not configured');
  }
  signature(id, code) {
    return crypto.createHmac('sha256', this.secret).update(`${id}:${code}`).digest('hex');
  }
  async send(rawPhone, ip, { intentHash = null, purpose = 'login' } = {}) {
    this.requireConfigured();
    const phone = normalizePhone(rawPhone);
    if (!phone || !/^\+989\d{9}$/.test(phone))
      throw httpError(400, 'phone_not_iranian', 'enter an Iranian mobile number');
    const id = crypto.randomUUID();
    const code = String(crypto.randomInt(1000000)).padStart(6, '0');
    await this.repository.transaction(async (transaction) => {
      await transaction.lockSender(ip, phone);
      const usage = await transaction.sendUsage(phone, ip);
      if (usage.elapsed !== null && Number(usage.elapsed) < this.resendSeconds)
        throw httpError(429, 'otp_too_soon', 'wait before another code', {
          retry_after: Math.ceil(this.resendSeconds - Number(usage.elapsed)),
        });
      if (usage.n >= this.maxPerHour || usage.ip_n >= 20)
        throw httpError(429, 'otp_too_many', 'too many SMS requests', {
          retry_after: 3600,
        });
      await transaction.replaceChallenge({
        id,
        phone,
        ip,
        codeHash: this.signature(id, code),
        ttlSeconds: this.ttlSeconds,
        intentHash,
        purpose,
      });
      if (this.jobs) {
        await this.jobs.enqueue(transaction.client, this.jobKind ?? purpose, id, {
          payload: seal(code, this.secret, id),
          ttl: this.ttlSeconds,
        });
      } else await transaction.purgeChallenges();
    });
    if (!this.jobs)
      try {
        await this.sms.sendCode(phone, code);
      } catch {
        await this.repository.transaction((transaction) => transaction.consumeChallenge(id));
        throw httpError(502, 'sms_failed', 'SMS code could not be sent');
      }
    return {
      challenge_id: id,
      expires_in: this.ttlSeconds,
      resend_in: this.resendSeconds,
    };
  }
}
