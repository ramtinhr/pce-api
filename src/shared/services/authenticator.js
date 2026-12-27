import crypto from 'node:crypto';
import { asciiDigits } from '../domain/identity.js';
import { withTransaction } from '../infrastructure/db.js';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes) {
  const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map((chunk) => alphabet[parseInt(chunk.padEnd(5, '0'), 2)]).join('');
}
function key() {
  const value = process.env.PCE_AUTHENTICATOR_KEY;
  if (!/^[\da-f]{64}$/i.test(value ?? '')) throw failure(503, 'authenticator_unavailable');
  return Buffer.from(value, 'hex');
}
function failure(statusCode, code) {
  return Object.assign(new Error(code), { statusCode, code });
}
function seal(secret, identity) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(JSON.stringify(identity)));
  const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}
function open(sealed, identity) {
  const data = Buffer.from(sealed, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(JSON.stringify(identity)));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}
export function matchingStep(secret, code, lastStep, now = Date.now()) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(asciiDigits(code))) return null;
  const input = Buffer.from(asciiDigits(code));
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    if (step < 0 || step <= Number(lastStep)) continue;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const hash = crypto.createHmac('sha1', secret).update(counter).digest();
    const offset = hash[hash.length - 1] & 15;
    const otp = (hash.readUInt32BE(offset) & 0x7fffffff) % 1000000;
    if (crypto.timingSafeEqual(input, Buffer.from(String(otp).padStart(6, '0')))) return step;
  }
  return null;
}

export async function lockedAuthenticator(db, realm, id) {
  const identity = [realm, String(id)];
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(identity)]);
  const { rows } = await db.query(
    'SELECT *, pending_until > now() AS pending_valid, attempts_until > now() AS attempts_active FROM marketbot_authenticators WHERE realm=$1 AND account_id=$2', identity,
  );
  return { identity, record: rows[0] };
}

export async function verifyAuthenticator(db, realm, id, code, { required = false } = {}) {
  const { identity, record } = await lockedAuthenticator(db, realm, id);
  if (!record?.secret) return required ? 'authenticator_not_enabled' : null;
  if (!code) return 'authenticator_required';
  const step = matchingStep(open(record.secret, identity), code, record.last_step);
  if (step === null) return 'authenticator_invalid';
  await db.query('UPDATE marketbot_authenticators SET last_step=$3 WHERE realm=$1 AND account_id=$2', [...identity, step]);
  return null;
}

export async function authenticatorSettings(pg, realm, id, label, action, code) {
  const result = await withTransaction(pg, async (db) => {
    const { identity, record } = await lockedAuthenticator(db, realm, id);
    if (!action) return { enabled: Boolean(record?.secret), available: /^[\da-f]{64}$/i.test(process.env.PCE_AUTHENTICATOR_KEY ?? '') };
    if (action === 'setup') {
      if (record?.secret) throw failure(409, 'authenticator_enabled');
      const secret = crypto.randomBytes(20);
      await db.query(`INSERT INTO marketbot_authenticators (realm, account_id, pending_secret, pending_until)
        VALUES ($1,$2,$3,now()+interval '10 minutes')
        ON CONFLICT (realm, account_id) DO UPDATE SET pending_secret=excluded.pending_secret, pending_until=excluded.pending_until`,
      [...identity, seal(secret, identity)]);
      const issuer = realm === 'admin' ? 'PCE Backoffice' : 'PCE';
      const setup_key = base32(secret);
      return { setup_key, uri: `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${setup_key}&issuer=${encodeURIComponent(issuer)}` };
    }
    const enabling = action === 'enable';
    const secret = enabling ? record?.pending_valid && !record.secret && record.pending_secret : record?.secret;
    if (!secret) throw failure(409, 'authenticator_setup_required');
    if (record.attempts_active && record.failed_attempts >= 5) throw failure(429, 'authenticator_locked');
    const step = matchingStep(open(secret, identity), code, enabling ? -1 : record.last_step);
    if (step === null) {
      await db.query(`UPDATE marketbot_authenticators SET
        failed_attempts=CASE WHEN attempts_until>now() THEN failed_attempts+1 ELSE 1 END,
        attempts_until=CASE WHEN attempts_until>now() THEN attempts_until ELSE now()+interval '5 minutes' END
        WHERE realm=$1 AND account_id=$2`, identity);
      return { invalid: true };
    }
    await db.query(`UPDATE marketbot_authenticators SET secret=$3, last_step=$4,
      pending_secret=NULL, pending_until=NULL, failed_attempts=0, attempts_until=NULL WHERE realm=$1 AND account_id=$2`,
    [...identity, enabling ? secret : null, step]);
    return { enabled: enabling };
  });
  if (result.invalid) throw failure(400, 'authenticator_invalid');
  return result;
}
