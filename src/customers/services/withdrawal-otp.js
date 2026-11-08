import { WithdrawalOtpRepository } from '../repositories/withdrawal-otp.js';
import crypto from 'node:crypto';
import { SmsChallenges } from './sms-challenges.js';
import { CustomerAuthRepository } from '../repositories/auth.js';
import { httpError } from '../domain/errors.js';

/** Shares SMS throttling mechanics with login, but uses a separate challenge store. */
export class WithdrawalOtp {
  constructor(pg, auth) {
    this.repository = new WithdrawalOtpRepository();
    this.sender = new SmsChallenges(pg, {
      secret: auth.secret, sms: auth.sms, ttlSeconds: auth.ttlSeconds,
      resendSeconds: auth.resendSeconds, maxAttempts: auth.maxAttempts,
      maxPerHour: auth.maxPerHour,
      repository: new CustomerAuthRepository(pg, { challenges: 'marketbot_withdrawal_challenges' }),
    });
  }
  send(customer, ip) { return this.sender.send(customer.phone, ip); }

  // Failed guesses are committed by the caller; successful consumption commits
  // together with the withdrawal and its ledger reservation.
  async verify(client, customer, code) {
    this.sender.requireConfigured();
    const otp = await this.repository.latest(client, customer.phone);
    if (!otp || otp.consumed_at || otp.expired || otp.attempts >= this.sender.maxAttempts)
      return 'otp_missing';
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return 'otp_invalid';
    const expected = Buffer.from(otp.code_hash, 'hex');
    const actual = Buffer.from(this.sender.signature(otp.id, code), 'hex');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      await this.repository.fail(client, otp.id);
      return 'otp_wrong';
    }
    await this.repository.consume(client, otp.id);
    return null;
  }
  failure(code) { throw httpError(400, code, 'withdrawal code could not be verified'); }
}
