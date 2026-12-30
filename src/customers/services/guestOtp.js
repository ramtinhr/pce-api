import { createHmac, timingSafeEqual } from 'node:crypto';
import { SmsChallenges } from './sms-challenges.js';
import { CustomerAuthRepository } from '../repositories/auth.js';
import { guestChallenges } from '../repositories/guestChallenges.js';

export class GuestOtp extends SmsChallenges {
  constructor(pg, auth) {
    super(pg, {
      secret: auth.secret,
      jobs: auth.jobs,
      jobKind: 'guest_otp',
      sms: auth.withdrawalSms ?? auth.sms,
      ttlSeconds: auth.ttlSeconds,
      resendSeconds: auth.resendSeconds,
      maxAttempts: auth.maxAttempts,
      maxPerHour: auth.maxPerHour,
      repository: new CustomerAuthRepository(pg, { challenges: 'cash_guest_challenges' }),
    });
  }
  intent(p, operator) {
    return createHmac('sha256', this.secret)
      .update(
        JSON.stringify([
          'guest-pickup',
          p.order_id,
          p.id,
          p.site_id,
          p.amount,
          p.buyer,
          p.phone,
          p.national_id,
          operator,
        ]),
      )
      .digest('hex');
  }
  challenge(p, operator, ip) {
    return this.send(p.phone, ip, { intentHash: this.intent(p, operator) });
  }
  async verify(db, p, operator, code) {
    this.requireConfigured();
    const row = await guestChallenges.latest(db, p.phone);
    if (
      !row ||
      row.expired ||
      row.consumed_at ||
      row.attempts >= this.maxAttempts ||
      row.intent_hash !== this.intent(p, operator)
    )
      return false;
    const valid =
      typeof code === 'string' &&
      /^\d{6}$/.test(code) &&
      timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(this.signature(row.id, code)));
    await guestChallenges.record(db, row.id, valid);
    return valid;
  }
}
