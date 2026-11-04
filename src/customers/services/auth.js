import { CustomerAuthRepository } from '../repositories/auth.js';
import crypto from 'node:crypto';
import { normalizePhone } from '../../shared/domain/identity.js';
import { httpError } from '../domain/errors.js';
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
export class CustomerAuth {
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
    } = {},
  ) {
    this.repository = repository ?? new CustomerAuthRepository(pg);
    Object.assign(this, {
      secret,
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
      throw httpError(
        503,
        'not_configured',
        'customer SMS authentication is not configured',
      );
  }
  signature(id, code) {
    return crypto
      .createHmac('sha256', this.secret)
      .update(`${id}:${code}`)
      .digest('hex');
  }
  async send(rawPhone, ip) {
    this.requireConfigured();
    const phone = normalizePhone(rawPhone);
    if (!phone || !/^\+989\d{9}$/.test(phone))
      throw httpError(
        400,
        'phone_not_iranian',
        'enter an Iranian mobile number',
      );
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
      });
      await this.sms.sendCode(phone, code);
      await transaction.purgeChallenges();
    });
    return {
      challenge_id: id,
      expires_in: this.ttlSeconds,
      resend_in: this.resendSeconds,
    };
  }
  async verify(id, rawCode) {
    this.requireConfigured();
    const code = String(rawCode ?? '')
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
    if (
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(String(id)) ||
      !/^\d{6}$/.test(code)
    )
      throw httpError(400, 'otp_invalid', 'invalid challenge or code');
    const outcome = await this.repository.transaction(async (transaction) => {
      const otp = await transaction.findChallenge(id);
      if (!otp || otp.consumed_at) return { failure: 'otp_missing' };
      if (otp.expired) return { failure: 'otp_expired' };
      if (otp.attempts >= this.maxAttempts) return { failure: 'otp_locked' };
      const expected = Buffer.from(otp.code_hash, 'hex');
      const actual = Buffer.from(this.signature(id, code), 'hex');
      if (
        expected.length !== actual.length ||
        !crypto.timingSafeEqual(expected, actual)
      ) {
        await transaction.recordFailure(id);
        return {
          failure:
            otp.attempts + 1 >= this.maxAttempts ? 'otp_locked' : 'otp_wrong',
        };
      }
      await transaction.lockPhone(otp.phone);
      const user =
        (await transaction.findUser(otp.phone)) ??
        (await transaction.createUser(
          otp.phone,
          `customer_${crypto.randomBytes(12).toString('hex')}`,
        ));
      if (user.status !== 'active')
        throw httpError(403, 'blocked', 'customer account is not active');
      const token = crypto.randomBytes(32).toString('base64url');
      await transaction.createSession(hash(token), user);
      await transaction.consumeChallenge(id);
      return {
        result: {
          status: 'ok',
          token,
          user: this.publicUser(user),
          verified: true,
        },
      };
    });
    // Commit failed guesses before returning an error; rollback must not reset attempts.
    if (outcome.failure)
      throw httpError(400, outcome.failure, 'code could not be verified');
    return outcome.result;
  }
  publicUser(user) {
    return {
      id: user.id,
      phone: user.phone,
      first_name: user.first_name ?? null,
      last_name: user.last_name ?? null,
      username: user.username,
      telegram_id: null,
      created_at: user.created_at,
    };
  }
  async authenticate(token) {
    if (!token) return null;
    const user = await this.repository.findSession(hash(token));
    return user ? this.publicUser(user) : null;
  }
  async logout(token) {
    if (token) await this.repository.deleteSession(hash(token));
  }
}
