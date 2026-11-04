import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { walletIdentity, HD_SCHEME } from './hdNetworks.js';
function validateKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Wallet encryption requires a 32-byte key');
}
function context({ walletId, keyId }) {
  return Buffer.from(JSON.stringify(['marketbot-hd', 2, walletIdentity(walletId), walletIdentity(keyId), HD_SCHEME]));
}
function decode(value, length) {
  if (typeof value !== 'string' || value.length > 16384) throw new Error();
  const data = Buffer.from(value, 'base64');
  if (data.toString('base64') !== value || (length && data.length !== length)) throw new Error();
  return data;
}
// Expected wallet/key identities must come from trusted deployment configuration.
export function encryptWalletSecret(secret, key, expected) {
  validateKey(key);
  const aad = context(expected);
  if (typeof secret !== 'string' || !secret || Buffer.byteLength(secret) > 8192) throw new Error('Invalid wallet secret');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const plain = Buffer.from(secret);
  try {
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { version: 2, walletId: expected.walletId, keyId: expected.keyId, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  } finally { plain.fill(0); }
}
export function decryptWalletSecret(envelope, key, expected) {
  validateKey(key);
  let plain;
  try {
    const aad = context(expected);
    if (envelope?.version !== 2 || envelope.walletId !== expected.walletId || envelope.keyId !== expected.keyId) throw new Error();
    const cipher = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, 12), { authTagLength: 16 });
    cipher.setAAD(aad);
    cipher.setAuthTag(decode(envelope.tag, 16));
    plain = Buffer.concat([cipher.update(decode(envelope.data)), cipher.final()]);
    if (!plain.length || plain.length > 8192) throw new Error();
    return plain.toString('utf8');
  } catch { throw new Error('Wallet secret authentication failed'); }
  finally { plain?.fill(0); }
}
