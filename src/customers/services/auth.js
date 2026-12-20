import { SmsChallenges } from './sms-challenges.js';
import crypto from 'node:crypto';
import { httpError } from '../domain/errors.js';
import { asciiDigits } from '../../shared/domain/identity.js';
import { normalizeUserInput } from '../../shared/services/users.js';
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const normalizeCode = (value) => typeof value === 'string' ? asciiDigits(value) : '';

function matchesCode(expectedHash, actualHash) {
  const expected = Buffer.from(expectedHash ?? '', 'hex');
  const actual = Buffer.from(actualHash, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function signupTokenHash(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw httpError(400, 'signup_invalid', 'signup verification is invalid or expired');
  return hash(token);
}

function signupProfile({ first_name, last_name, national_id, referral_id }) {
  const { first_name: firstName, last_name: lastName, national_id: nationalId } =
    normalizeUserInput({ first_name, last_name, national_id });
  if (!firstName || !lastName || !nationalId || /[\p{Cc}]/u.test(firstName + lastName))
    throw httpError(400, 'signup_profile_invalid', 'first name, last name and national ID are required');
  const referralId = typeof referral_id === 'string' ? referral_id.trim() : referral_id;
  if (referralId != null && referralId !== '' && (typeof referralId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(referralId)))
    throw httpError(400, 'signup_profile_invalid', 'invalid referral ID');
  return { firstName, lastName, nationalId, referralId: referralId || null };
}

function signupEmail(rawEmail) {
  const { email } = normalizeUserInput({ email: rawEmail });
  if (email && /[\p{Cc}<>(),:;"\\]/u.test(email))
    throw httpError(400, 'email_invalid', 'email is not a valid address');
  return email;
}

export class CustomerAuth extends SmsChallenges {
  constructor(pg, { withdrawalSms, email, ...options } = {}) {
    super(pg, options);
    this.withdrawalSms = withdrawalSms ?? this.sms;
    this.email = email;
  }

  verify(id, rawCode) {
    return this.#verifyPhone(id, rawCode, 'login');
  }

  sendSignupPhone(phone, ip) {
    return this.send(phone, ip, { purpose: 'signup' });
  }

  verifySignupPhone(id, rawCode) {
    return this.#verifyPhone(id, rawCode, 'signup');
  }

  async #verifyPhone(id, rawCode, purpose) {
    this.requireConfigured();
    const code = normalizeCode(purpose === 'login' && Number.isInteger(rawCode) ? String(rawCode) : rawCode);
    if (
      typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
      !/^\d{6}$/.test(code)
    )
      throw httpError(400, 'otp_invalid', 'invalid challenge or code');
    const outcome = await this.repository.transaction(async (transaction) => {
      const otp = await transaction.lockCustomerChallenge({ id });
      if (!otp || otp.consumed_at || otp.purpose !== purpose || otp.signup_token_hash) return { failure: 'otp_missing' };
      if (otp.expired) return { failure: 'otp_expired' };
      if (otp.attempts >= this.maxAttempts) return { failure: 'otp_locked' };
      if (!matchesCode(otp.code_hash, this.signature(otp.id, code))) {
        await transaction.recordFailure(id);
        return {
          failure:
            otp.attempts + 1 >= this.maxAttempts ? 'otp_locked' : 'otp_wrong',
        };
      }
      const user = await transaction.findUser(otp.phone);
      if (purpose === 'signup' && !user) {
        const token = randomToken();
        await transaction.verifySignupPhone(otp.id, hash(token));
        return { result: { signup_token: token, expires_in: 600 } };
      }
      await transaction.consumeChallenge(otp.id);
      if (purpose === 'signup' || !user)
        return { failure: purpose === 'signup' ? 'account_exists' : 'signup_required' };
      if (user.status !== 'active')
        return { failure: 'blocked' };
      return { result: await this.#createSession(transaction, user) };
    });
    // Commit failed guesses before returning an error; rollback must not reset attempts.
    if (outcome.failure === 'blocked') throw httpError(403, 'blocked', 'customer account is not active');
    if (outcome.failure)
      throw httpError(400, outcome.failure, 'code could not be verified');
    return outcome.result;
  }

  async sendSignupEmail(token, rawEmail, ip) {
    this.requireConfigured();
    if (!this.email?.configured) throw httpError(503, 'email_unavailable', 'email verification is unavailable');
    const tokenHash = signupTokenHash(token);
    const email = signupEmail(rawEmail);
    if (!email) throw httpError(400, 'email_invalid', 'email is required');
    const code = String(crypto.randomInt(1000000)).padStart(6, '0');
    const id = await this.repository.transaction(async (transaction) => {
      const signup = await this.#activeSignup(transaction, tokenHash);
      if (signup.email_sent_at) throw httpError(409, 'email_already_requested', 'an email code was already requested for this signup');
      if (!await transaction.reserveSignupEmail(signup.id, email, ip, this.signature(`signup-email:${signup.id}`, code)))
        throw httpError(429, 'email_otp_limited', 'email verification limit reached', { retry_after: 3600 });
      return signup.id;
    });
    try {
      await this.email.sendCode(email, code);
    } catch {
      await this.repository.transaction((transaction) => transaction.consumeChallenge(id));
      throw httpError(502, 'email_failed', 'email code could not be sent');
    }
    return { status: 'sent' };
  }

  async completeSignup(body) {
    this.requireConfigured();
    const tokenHash = signupTokenHash(body?.signup_token);
    const profile = signupProfile(body);
    const email = signupEmail(body.email);
    const outcome = await this.repository.transaction(async (transaction) => {
      const signup = await this.#activeSignup(transaction, tokenHash);
      if (email && email !== signup.signup_email)
        throw httpError(400, 'email_verification_required', 'request a code for this email before completing signup');
      if (signup.signup_email) {
        if (signup.email_attempts >= this.maxAttempts) return { failure: 'email_otp_locked' };
        const code = normalizeCode(body.email_code);
        if (!/^\d{6}$/.test(code)) throw httpError(400, 'email_otp_invalid', 'enter the email code');
        if (!matchesCode(signup.email_code_hash, this.signature(`signup-email:${signup.id}`, code))) {
          await transaction.recordEmailFailure(signup.id);
          return { failure: signup.email_attempts + 1 >= this.maxAttempts ? 'email_otp_locked' : 'email_otp_wrong' };
        }
      }
      const user = await transaction.createSignupUser(signup.phone, `customer_${crypto.randomBytes(12).toString('hex')}`, profile, signup.signup_email);
      await transaction.consumeChallenge(signup.id);
      return user ? { result: await this.#createSession(transaction, user) } : { failure: 'signup_conflict' };
    });
    if (outcome.failure) {
      const conflict = outcome.failure === 'signup_conflict';
      throw httpError(conflict ? 409 : 400, outcome.failure, conflict ? 'signup could not be completed with these details' : 'email code could not be verified');
    }
    return outcome.result;
  }

  async #activeSignup(transaction, tokenHash) {
    const signup = await transaction.lockCustomerChallenge({ tokenHash });
    if (!signup || signup.consumed_at || signup.expired || signup.purpose !== 'signup' || signup.signup_token_hash !== tokenHash)
      throw httpError(400, 'signup_invalid', 'signup verification is invalid or expired');
    return signup;
  }

  async #createSession(transaction, user) {
    const token = randomToken();
    await transaction.createSession(hash(token), user);
    return { status: 'ok', token, user: this.publicUser(user), verified: true };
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
