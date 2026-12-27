import crypto from 'node:crypto';
import { authenticatorSettings } from '../src/shared/services/authenticator.js';

// Advance only the test clock so consecutive withdrawals get fresh TOTP codes.
const clocks = new WeakMap();
export async function enrollCustomer(t, pg, id) {
  process.env.PCE_AUTHENTICATOR_KEY ??= crypto.randomBytes(32).toString('hex');
  if (!clocks.has(t)) {
    const clock = { now: Date.now() };
    clocks.set(t, clock);
    t.mock.method(Date, 'now', () => clock.now);
  }
  const clock = clocks.get(t);
  const settings = (action, code) => authenticatorSettings(pg, 'customer', id, 'test', action, code);
  const setup = await settings('setup');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...setup.setup_key].map(c=>alphabet.indexOf(c).toString(2).padStart(5,'0')).join('');
  const secret = Buffer.from(bits.match(/.{8}/g).map(b=>parseInt(b,2)));
  function codeAt(step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = crypto.createHmac('sha1',secret).update(counter).digest();
    return String((digest.readUInt32BE(digest[19] & 15)&0x7fffffff)%1000000).padStart(6,'0');
  }
  await settings('enable', codeAt(Math.floor(clock.now / 30000) - 1));
  return () => {
    clock.now += 30000;
    return codeAt(Math.floor(clock.now / 30000));
  };
}
