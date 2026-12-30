import { verifyAuthenticator } from '../../shared/services/authenticator.js';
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
      secret: auth.secret, jobs: auth.jobs, jobKind: this.constructor.jobKind ?? 'withdrawal_otp', sms: auth.withdrawalSms ?? auth.sms, ttlSeconds: auth.ttlSeconds,
      resendSeconds: auth.resendSeconds, maxAttempts: auth.maxAttempts,
      maxPerHour: auth.maxPerHour,
      repository: new CustomerAuthRepository(pg, { challenges: 'marketbot_withdrawal_challenges' }),
    });
  }
  intentHash(customer, request) {
    return crypto.createHmac('sha256', this.sender.secret).update(JSON.stringify([
      customer.id, customer.phone, 'IRT', request.amount, request.recipient_type,
      request.bank_account_id, request.destination, request.beneficiary_name,
    ])).digest('hex');
  }
  send(customer, ip, request) {
    return this.sender.send(customer.phone, ip, { intentHash: this.intentHash(customer, request) });
  }

  // Failed guesses are committed by the caller; successful consumption commits
  // together with the withdrawal and its ledger reservation.
  async verify(client, customer, code, request, authenticatorCode) {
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
    if (!otp.intent_hash || otp.intent_hash !== this.intentHash(customer, request))
      return 'otp_intent_mismatch';
    const factor = await verifyAuthenticator(client, 'customer', customer.id, authenticatorCode);
    if (factor) {
      if (factor === 'authenticator_invalid') await this.repository.fail(client, otp.id);
      return factor;
    }
    await this.repository.consume(client, otp.id);
    return null;
  }
  failure(code) { throw httpError(400, code, 'withdrawal code could not be verified'); }
}
