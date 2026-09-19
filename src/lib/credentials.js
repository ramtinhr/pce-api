// Encryption for the exchange credentials the provider settings page stores.
//
// This service used to hold no exchange credentials at all. It now writes them
// into providers.config so an operator can rotate a key without editing the
// bot's .env and redeploying - but it still never *uses* them: it encrypts on
// the way in, serves only a mask on the way out, and the trading bot is the
// only thing that ever decrypts one (marketbot/internal/provider/registration).
//
// AES-256-GCM, because a stored key must be both secret and tamper-evident: a
// base URL or an API key swapped in the database by someone with only write
// access would otherwise send signed orders to a host of their choosing. GCM's
// tag makes that fail to decrypt rather than succeed quietly.
//
// The envelope is `enc:v1:<base64(iv|tag|ciphertext)>`, and both sides parse it
// by that prefix - so a value that was never encrypted (a legacy plaintext row)
// is recognisable rather than being fed to the cipher as garbage.

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12; // GCM's standard nonce length.
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class CredentialsKeyError extends Error {
  constructor(message) {
    super(message);
    // An operator misconfiguration, not a caller's mistake: the page asked for
    // something reasonable and the service cannot honour it.
    this.statusCode = 503;
  }
}

/**
 * The service's credential key, from CREDENTIALS_KEY: 32 bytes as base64 or
 * hex. Resolved per call rather than at import, so a test (and `node --watch`)
 * can set the variable after the module is loaded.
 */
export function credentialsKey() {
  const raw = (process.env.CREDENTIALS_KEY || '').trim();
  if (!raw) {
    throw new CredentialsKeyError(
      'CREDENTIALS_KEY is not set - provider credentials cannot be stored or read without it (see .env.example)',
    );
  }
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new CredentialsKeyError(
      `CREDENTIALS_KEY must decode to ${KEY_BYTES} bytes, got ${buf.length} - generate one with \`openssl rand -base64 32\``,
    );
  }
  return buf;
}

/** Whether the service can store credentials at all, for the page to grey out the form. */
export function credentialsAvailable() {
  try {
    credentialsKey();
    return true;
  } catch {
    return false;
  }
}

export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** @param {string} plaintext @returns {string} `enc:v1:...` */
export function encryptSecret(plaintext) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', credentialsKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

/**
 * The plaintext behind an `enc:v1:` envelope. A value stored before this
 * existed has no prefix and is returned as-is, so an operator who seeded
 * providers.config by hand is not locked out of their own row.
 */
export function decryptSecret(stored) {
  if (typeof stored !== 'string' || stored === '') return '';
  if (!isEncrypted(stored)) return stored;

  const blob = Buffer.from(stored.slice(PREFIX.length), 'base64');
  if (blob.length <= IV_BYTES + TAG_BYTES) throw new CredentialsKeyError('stored credential is truncated');

  const decipher = createDecipheriv('aes-256-gcm', credentialsKey(), blob.subarray(0, IV_BYTES));
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    // GCM's tag check failed: either the row was tampered with or
    // CREDENTIALS_KEY is not the key it was written with. Both are operator
    // problems, and neither should look like an empty credential.
    throw new CredentialsKeyError(
      'stored credential could not be decrypted - CREDENTIALS_KEY does not match the one it was saved with',
    );
  }
}

/**
 * What the API is allowed to say about a stored secret: that it exists, how
 * long it is, and its last four characters - enough for an operator to tell
 * which key is in there without the page ever holding the key itself.
 */
export function maskSecret(plaintext) {
  const s = String(plaintext ?? '');
  if (s === '') return null;
  const tail = s.length > 4 ? s.slice(-4) : '';
  return { set: true, length: s.length, hint: `${'•'.repeat(Math.min(12, Math.max(4, s.length - tail.length)))}${tail}` };
}

/** Constant-time compare, for confirming a value the operator re-typed. */
export function secretsEqual(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
