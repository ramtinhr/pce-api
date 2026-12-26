import sharp from 'sharp';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exchangeDb } from './pglite.js';
import { Kyc } from '../src/shared/services/kyc.js';

test('KYC advances one level only after a reviewer confirms all checks', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const { rows: [user] } = await pg.query(
    "INSERT INTO exchange.users(username, display_name) VALUES ('kyc_user','KYC User') RETURNING id",
  );
  const kyc = new Kyc(pg);
  await assert.rejects(kyc.request(user.id, 2), { statusCode: 409 });
  await assert.rejects(kyc.request(user.id, 1), { statusCode: 400 });
  await assert.rejects(kyc.request(user.id, 1, 'ZmFrZQ=='), { statusCode: 400 });
  const image = (await sharp({ create: { width: 600, height: 400, channels: 3, background: 'white' } })
    .png().toBuffer()).toString('base64');
  const first = await kyc.request(user.id, 1, image);
  await assert.rejects(kyc.request(user.id, 1, image), { statusCode: 409 });
  assert.equal((await sharp(await kyc.document(first.id)).metadata()).format, 'jpeg');
  assert.equal(first.identity_image, undefined);
  assert.equal((await kyc.queue(0)).reviews[0].id, first.id);
  await assert.rejects(kyc.decide(first.id, {
    decision: 'approved', reason: 'Reviewed', checks: ['government_id'],
  }, 'admin:test'), { statusCode: 400 });
  await kyc.decide(first.id, { decision: 'rejected', reason: 'Needs review again' }, 'admin:test');
  assert.equal((await kyc.status(user.id)).kyc_level, 0);
  const retry = await kyc.request(user.id, 1, image);
  await kyc.decide(retry.id, {
    decision: 'approved', reason: 'Verified', checks: ['government_id', 'mobile_ownership'],
  }, 'admin:test');
  await assert.rejects(kyc.document(retry.id), { statusCode: 404 });
  const status = await kyc.status(user.id);
  assert.equal(status.kyc_level, 1);
  assert.equal(status.latest_review.status, 'approved');
  assert.equal(status.latest_review.reason, undefined);
  assert.equal((await kyc.queue(0)).reviews.length, 0);
  assert.equal((await kyc.request(user.id, 2)).target_level, 2);
});
