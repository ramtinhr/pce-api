import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
const { PGlite } = await import('@electric-sql/pglite');
const { authenticatorSettings, matchingStep, verifyAuthenticator } = await import('../src/shared/services/authenticator.js');
const { withTransaction } = await import('../src/shared/infrastructure/db.js');
test('authenticator enrollment, RFC vector, replay prevention, and disable', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  await db.exec(await readFile(new URL('../migrations/028_authenticator.sql', import.meta.url),'utf8'));
  const pool = {connect: async () => ({query: db.query.bind(db), release() {}})};
  process.env.PCE_AUTHENTICATOR_KEY = crypto.randomBytes(32).toString('hex');
  const vector = Buffer.from('12345678901234567890');
  assert.equal(matchingStep(vector,'287082',-1,59000),1);
  assert.equal(matchingStep(vector,'287082',1,59000),null);
  const settings = (action,code) => authenticatorSettings(pool,'admin',1,'operator',action,code);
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
  const step = Math.floor(Date.now()/30000);
  await assert.rejects(settings('enable','bad'), /authenticator_invalid/);
  assert.equal((await settings('enable',codeAt(step-1))).enabled,true);
  const verify = (code) => withTransaction(pool,c=>verifyAuthenticator(c,'admin',1,code));
  assert.equal(await verify(), 'authenticator_required');
  assert.equal(await verify(codeAt(step)), null);
  assert.equal(await verify(codeAt(step)), 'authenticator_invalid');
  assert.equal((await settings('disable',codeAt(step+1))).enabled,false);
  assert.equal(await verify(), null);
});
