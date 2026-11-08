import { SmsChallenges } from './sms-challenges.js';
import crypto from 'node:crypto';
import { httpError } from '../domain/errors.js';
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
export class CustomerAuth extends SmsChallenges {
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
