import { enrollCustomer } from './customerFactor.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { CryptoFunding } from '../src/shared/services/cryptoFunding.js';
import { CryptoPayouts } from '../src/shared/services/cryptoPayouts.js';
import { validatePayoutSettings, validatePreparedPayout } from '../src/shared/infrastructure/blockchain/payoutPolicy.js';

const destination = '0x' + 'a'.repeat(40);
const txId = '0x' + 'b'.repeat(64);
const settings = { payouts: { socketPath: '/private/payout.sock', networks: {
  BEP20: { assets: ['USDT'], maxFeeUnits: '1000000000000000' },
} } };

test('durable payouts reserve until independent confirmation and recover without a second transaction', async t => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const user = randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)', [user, user]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'USDT',100)", [user]);
  let verified = false, prepareCalls = 0, broadcastCalls = 0, intent;
  const verifier = { enabled: () => true, async verify() {
    if (!verified) throw Object.assign(new Error('not confirmed'), { statusCode: 409 });
    return { amount: '1', units: '1000000000000000000', timestamp: Math.floor(Date.now()/1000),
      block_id: 'block', confirmations: 30, transfers: [{ index: 'log:0', units: '1000000000000000000' }] };
  } };
  const nextCode = await enrollCustomer(t, pg, user);
  const funding = new CryptoFunding(pg, settings, { verifier, validateAddress: async () => true });
  const create = async () => (await funding.withdraw(user, { authenticator_code: nextCode(),
    asset: 'USDT', network: 'BEP20', amount: '1', destination,
  }, randomUUID())).withdrawal;
  let w = await create();
  const approve = (w, key = randomUUID()) => funding.review(w.id, 'approve', {
    revision: w.revision, reason: 'operator approved',
  }, 'admin:test', key);
  const signer = {
    async prepare(value) {
      prepareCalls++;
      if (intent) assert.deepEqual(value, intent);
      intent = value;
      return { intentId: value.id, network: value.network, txId, feeUnits: '1000' };
    },
    async broadcast(value, id) {
      broadcastCalls++;
      assert.equal(value.id, intent.id);
      assert.equal(id, txId);
      // Simulate the chain accepting the transaction but its HTTP response being lost.
      if (broadcastCalls === 1) throw new Error('lost response');
      return { txId };
    },
  };
  const worker = new CryptoPayouts({ pg, funding, signer, log: { warn() {} } });
  const job = async () => (await pg.query('SELECT * FROM marketbot_crypto_payouts WHERE withdrawal_id=$1', [w.id])).rows[0];
  const due = () => pg.query("UPDATE marketbot_crypto_payouts SET next_attempt_at=now()-interval '1 second' WHERE withdrawal_id=$1", [w.id]);
  const frozen = async () => (await pg.query("SELECT frozen::text FROM exchange.wallets WHERE user_id=$1 AND asset='USDT'", [user])).rows[0].frozen;

  await t.test('approval and queue insertion are atomic and idempotent', async () => {
    assert.equal(await job(), undefined);
    const key = randomUUID(), original = w;
    w = (await approve(original, key)).withdrawal;
    await approve(original, key);
    assert.equal((await job()).state, 'queued');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM marketbot_crypto_payouts')).rows[0].n, 1);
    assert.equal(await frozen(), '1.000000000000000000');
  });
  await t.test('manual settlement and cancellation cannot race the worker', async () => {
    await assert.rejects(funding.cancel(user, w.id, randomUUID()), { statusCode: 409 });
    await assert.rejects(funding.review(w.id, 'paid', {
      revision: w.revision, reason: 'manual', tx_id: txId,
    }, 'admin:test', randomUUID()), { statusCode: 409 });
    await assert.rejects(funding.review(w.id, 'reject', {
      revision: w.revision, reason: 'refund',
    }, 'admin:test', randomUUID()), { statusCode: 409 });
  });
  await t.test('broadcast timeout retains the prepared identity and reservation', async () => {
    assert.equal(await worker.runOnce(), true);
    assert.equal((await job()).state, 'prepared');
    assert.equal((await job()).tx_id, txId);
    assert.equal(await frozen(), '1.000000000000000000');
    assert.equal(await worker.runOnce(), false); // durable backoff
    await due();
    await worker.runOnce();
    assert.equal((await job()).state, 'broadcast');
    assert.equal(prepareCalls, 1);
    assert.equal(broadcastCalls, 2);
  });
  await t.test('confirmation settles exactly once across restarts', async () => {
    verified = true;
    await due();
    const restarted = new CryptoPayouts({ pg, funding, signer, log: { warn() {} } });
    await restarted.runOnce();
    assert.equal((await job()).state, 'confirmed');
    assert.equal(await frozen(), '0.000000000000000000');
    const paid = (await funding.withdrawals(user)).withdrawals[0];
    assert.equal(paid.status, 'paid');
    assert.equal(paid.payout.tx_id, txId);
    assert.equal(await restarted.runOnce(), false);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM exchange.wallet_entries WHERE reference_id=$1 AND kind='debit'", [w.id])).rows[0].n, 1);
  });
  await t.test('database refuses mutation of an assigned intent or transaction', async () => {
    await assert.rejects(pg.query("UPDATE marketbot_crypto_payouts SET tx_id='other' WHERE withdrawal_id=$1", [w.id]), /immutable/);
    await assert.rejects(pg.query("UPDATE marketbot_crypto_payouts SET intent='{}' WHERE withdrawal_id=$1", [w.id]), /immutable/);
  });
  await t.test('approval failure rolls the queue back with the review', async () => {
    const pending = await create();
    await pg.query("ALTER TABLE marketbot_crypto_reviews ADD CONSTRAINT fail_review CHECK(action <> 'approve') NOT VALID");
    await assert.rejects(approve(pending));
    assert.equal((await pg.query('SELECT state FROM marketbot_crypto_payouts WHERE withdrawal_id=$1', [pending.id])).rows.length, 0);
    assert.equal((await pg.query('SELECT status FROM marketbot_crypto_withdrawals WHERE id=$1', [pending.id])).rows[0].status, 'pending');
    await pg.query('ALTER TABLE marketbot_crypto_reviews DROP CONSTRAINT fail_review');
  });
});

test('TRON resources and fee caps must be explicitly within the approved policy', () => {
  const intent = { id: 'request', network: 'TRC20', maxFeeUnits: '10000', allowTrxBurn: false };
  const good = { intentId: 'request', network: 'TRC20', feeUnits: '0',
    resources: { energyUnits: '65000', bandwidthUnits: '350', burnSun: '0' } };
  validatePreparedPayout(intent, good);
  for (const response of [
    { ...good, feeUnits: '10001' }, { ...good, intentId: 'wrong' },
    { ...good, resources: null }, { ...good, feeUnits: 100 },
    { ...good, feeUnits: '100', resources: { ...good.resources, burnSun: '100' } },
  ]) assert.throws(() => validatePreparedPayout(intent, response), { permanent: true });
  validatePreparedPayout({ ...intent, allowTrxBurn: true }, {
    ...good, feeUnits: '100', resources: { ...good.resources, burnSun: '100' },
  });
  for (const config of [
    { payouts: {} },
    { payouts: { socketPath: '/private/sock', networks: { BEP20: { assets: ['FAKE'], maxFeeUnits: '1' } } } },
    { payouts: { socketPath: '/private/sock', networks: { TRC20: { assets: ['TRX'], maxFeeUnits: '1' } } } },
  ]) assert.throws(() => validatePayoutSettings(config));
});

test('policy failure quarantines the job without broadcasting or releasing funds', async t => {
  const pg = await exchangeDb(); t.after(() => pg.end());
  const user = randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)', [user, user]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'USDT',10)", [user]);
  const nextCode = await enrollCustomer(t, pg, user);
  const funding = new CryptoFunding(pg, settings, {
    verifier: { enabled: () => true, verify: async () => assert.fail('must not verify before dispatch') },
    validateAddress: async () => true,
  });
  let w = (await funding.withdraw(user, { authenticator_code: nextCode(), asset: 'USDT', network: 'BEP20', amount: '1', destination }, randomUUID())).withdrawal;
  w = (await funding.review(w.id, 'approve', { revision: w.revision, reason: 'approved' }, 'admin:test', randomUUID())).withdrawal;
  const worker = new CryptoPayouts({ pg, funding, log: { warn() {} }, signer: {
    prepare: async intent => ({ intentId: intent.id, network: intent.network, txId, feeUnits: '9999999999999999' }),
    broadcast: async () => assert.fail('must not broadcast over budget'),
  } });
  await worker.runOnce();
  const job = (await pg.query('SELECT * FROM marketbot_crypto_payouts WHERE withdrawal_id=$1', [w.id])).rows[0];
  assert.equal(job.state, 'attention');
  assert.equal(job.last_error, 'payout_requires_reconciliation');
  assert.equal(job.tx_id, null);
  assert.equal((await pg.query("SELECT frozen::text FROM exchange.wallets WHERE user_id=$1 AND asset='USDT'", [user])).rows[0].frozen, '1.000000000000000000');
  assert.equal(await worker.runOnce(), false);
});

test('leases fence stale workers and expired claims preserve the same intent', async t => {
  const { CryptoPayoutRepository } = await import('../src/shared/repositories/cryptoPayouts.js');
  const pg = await exchangeDb(); t.after(() => pg.end());
  const user = randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)', [user, user]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'USDT',10)", [user]);
  const nextCode = await enrollCustomer(t, pg, user);
  const funding = new CryptoFunding(pg, settings, { verifier: { enabled: () => true }, validateAddress: async () => true });
  const w = (await funding.withdraw(user, { authenticator_code: nextCode(), asset: 'USDT', network: 'BEP20', amount: '1', destination }, randomUUID())).withdrawal;
  await funding.review(w.id, 'approve', { revision: w.revision, reason: 'approved' }, 'admin:test', randomUUID());
  const repo = new CryptoPayoutRepository(pg);
  const first = await repo.claim();
  assert.equal(await repo.claim(), null);
  await pg.query("UPDATE marketbot_crypto_payouts SET lease_until=now()-interval '1 second' WHERE withdrawal_id=$1", [w.id]);
  const second = await repo.claim();
  assert.notEqual(first.lease_token, second.lease_token);
  assert.deepEqual(first.intent, second.intent);
  await assert.rejects(repo.save(first, 'prepared', { txId }), /lease lost/);
  await repo.save(second, 'prepared', { txId });
});

test('private payout client bounds responses and enforces socket permissions', async t => {
  const { PayoutClient } = await import('../src/shared/infrastructure/hd-wallet/payoutClient.js');
  const { createServer } = await import('node:http');
  const { mkdtemp, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'payout-client-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'payout.sock');
  let mode = 'good', calls = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    if (mode === 'large') return res.end('x'.repeat(20000));
    if (mode === 'invalid') return res.end('{');
    if (mode === 'error') { res.statusCode = 500; return res.end('{}'); }
    res.end(JSON.stringify({ txId }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new PayoutClient(socketPath);
  await chmod(socketPath, 0o666);
  await assert.rejects(client.prepare({ id: 'one' }), /Unsafe/);
  assert.equal(calls.length, 0);
  await chmod(socketPath, 0o600);
  await client.prepare({ id: 'one' });
  await client.broadcast({ id: 'one', network: 'BEP20' }, txId);
  assert.deepEqual(calls, [
    { path: '/v1/payouts/prepare', body: { id: 'one' } },
    { path: '/v1/payouts/broadcast', body: { version: 1, intentId: 'one', network: 'BEP20', txId } },
  ]);
  for (mode of ['invalid', 'large', 'error']) await assert.rejects(client.prepare({ id: 'one' }));
});
