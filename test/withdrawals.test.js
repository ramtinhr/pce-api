import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { Withdrawals } from '../src/backoffice/services/withdrawals.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';

const actor = 'admin:reviewer';
const iban = 'IR820540102680020817909002';
test('withdrawal review keeps requests, reservations and audit history atomic', async t => {
  const pg = await exchangeDb(); t.after(() => pg.end());
  await pg.query(`CREATE TABLE IF NOT EXISTS public.miniapp_withdrawals (
    id UUID PRIMARY KEY, user_id BIGINT NOT NULL, exchange_user_id UUID NOT NULL,
    asset TEXT NOT NULL, amount NUMERIC(36,18) NOT NULL CHECK(amount > 0), network TEXT, destination TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','paid','rejected','cancelled')),
    note TEXT, bank_account_id UUID, recipient_type TEXT, beneficiary_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const service = new Withdrawals(pg);
  const review=service.review.bind(service);
  service.review=(...args)=>review(...args,randomUUID());
  async function seed(asset = 'IRT', amount = '100') {
    const user = randomUUID(), id = randomUUID();
    await pg.query('INSERT INTO exchange.users(kyc_level, id, username, display_name) VALUES (2,$1,$2,$2)', [user, user]);
    await pg.query('INSERT INTO exchange.wallets(user_id, asset, available, frozen) VALUES ($1,$2,1000,$3)', [user, asset, amount]);
    await pg.query(`INSERT INTO miniapp_withdrawals(id,user_id,exchange_user_id,asset,amount,destination,network,beneficiary_name)
      VALUES ($1,1,$2,$3,$4,$5,$6,'Recipient')`, [id,user,asset,amount,asset === 'IRT' ? iban : 'T'.repeat(34),asset === 'IRT' ? null : 'TRC20']);
    await pg.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,available_after,frozen_after,locked_after,actor,reference_type,reference_id)
      SELECT id,user_id,asset,'opening',1000+$3::numeric,1000+$3::numeric,0,1000+$3::numeric,0,0,'test',NULL,NULL FROM exchange.wallets WHERE user_id=$1 AND asset=$2`,[user,asset,amount]);
    await pg.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,available_after,frozen_after,locked_after,actor,reference_type,reference_id)
      SELECT id,user_id,asset,'freeze',$3::numeric,-$3::numeric,$3::numeric,1000,$3::numeric,0,'test','withdrawal',$4 FROM exchange.wallets WHERE user_id=$1 AND asset=$2`,[user,asset,amount,id]);
    return (await service.list()).withdrawals.find(w => w.id === id);
  }
  const wallet = async w => (await pg.query('SELECT available::text, frozen::text FROM exchange.wallets WHERE user_id=$1', [w.exchange_user_id])).rows[0];
  const body = (w, extra = {}) => ({ revision: w.revision, reason: 'operator verified', ...extra });
  await t.test('approval reserves funds; paid debits once; stale requests cannot replay', async () => {
    const w = await seed();
    const approved = await service.review(w.id, 'approve', body(w), actor);
    assert.equal(approved.status, 'processing');
    assert.equal(Number((await wallet(w)).frozen), 100);
    await assert.rejects(service.review(w.id, 'approve', body(w), actor), { statusCode: 409 });
    await assert.rejects(service.review(w.id, 'edit', body(approved, { amount: '50' }), actor), { statusCode: 409 });
    const paid = await service.review(w.id, 'paid', body(approved, { reason: 'BANK-12345' }), actor);
    assert.equal(paid.status, 'paid');
    assert.equal(Number((await wallet(w)).frozen), 0);
    assert.equal(Number((await wallet(w)).available), 1000);
    await assert.rejects(service.review(w.id, 'paid', body(approved), actor), { statusCode: 409 });
    await assert.rejects(service.review(w.id, 'reject', body(paid), actor), { statusCode: 409 });
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM exchange.wallet_entries WHERE reference_id=$1', [w.id])).rows[0].n, 2);
  });
  await t.test('queued settlement holds the reservation and replays after a lost worker acknowledgement',async()=>{
    const {Jobs}=await import('../src/shared/jobs/store.js');
    const jobs=new Jobs(pg);
    const queued=new Withdrawals(pg,jobs);
    const w=await seed();
    const approved=await queued.review(w.id,'approve',body(w),actor,randomUUID());
    const key=randomUUID();
    const submitted=await queued.review(w.id,'paid',body(approved),actor,key);
    assert.equal(submitted.status,'processing');
    assert.equal((await queued.review(w.id,'paid',body(approved),actor,key)).job_id,submitted.job_id);
    await assert.rejects(queued.review(w.id,'reject',body(approved),actor,randomUUID()),/settlement/);
    const job=await jobs.claim(submitted.job_id,'finance');
    for(let i=0;i<2;i++)assert.equal((await queued.review(w.id,'paid',body(approved),actor,'settle:'+job.id,job)).status,'paid');
    await jobs.finish(job,'completed');
    assert.equal(Number((await wallet(w)).frozen),0);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM exchange.wallet_entries WHERE reference_id=$1 AND kind='debit'",[w.id])).rows[0].n,1);
  });
  await t.test('rejection releases pending and processing reservations', async () => {
    for (const approve of [false, true]) {
      let w = await seed();
      if (approve) w = await service.review(w.id, 'approve', body(w), actor);
      const rejected = await service.review(w.id, 'reject', body(w), actor);
      assert.equal(rejected.status, 'rejected');
      assert.equal(Number((await wallet(w)).frozen), 0);
      assert.equal(Number((await wallet(w)).available), 1100);
      await assert.rejects(service.review(w.id, 'reject', body(w), actor), { statusCode: 409 });
    }
  });
  await t.test('pending amount edits adjust holds with exact decimal arithmetic', async () => {
    let w = await seed('USDT', '0.12345678');
    w = await service.review(w.id, 'edit', body(w, { amount: '0.22345678' }), actor);
    assert.equal(w.amount, '0.22345678');
    assert.equal((await wallet(w)).frozen, '0.223456780000000000');
    const before = w;
    w = await service.review(w.id, 'edit', body(w, { amount: '0.02345678' }), actor);
    assert.equal((await wallet(w)).frozen, '0.023456780000000000');
    await assert.rejects(service.review(w.id, 'edit', body(before, { note: 'stale' }), actor), { statusCode: 409 });
    await assert.rejects(service.review(w.id, 'edit', body(w, { amount: '999999' }), actor), { statusCode: 409 });
    assert.equal((await service.list()).withdrawals.find(r => r.id === w.id).amount, w.amount);
  });
  await t.test('note edits preserve saved bank linkage; destination changes detach the snapshot', async () => {
    let w = await seed();
    const account = randomUUID();
    await pg.query("UPDATE miniapp_withdrawals SET bank_account_id=$2,recipient_type='saved' WHERE id=$1", [w.id, account]);
    w = await service.review(w.id, 'edit', body(w, { note: 'reviewed' }), actor);
    assert.equal(w.bank_account_id, account);
    w = await service.review(w.id, 'edit', body(w, { beneficiary_name: 'Updated beneficiary' }), actor);
    assert.equal(w.bank_account_id, null);
    assert.equal(w.recipient_type, 'other');
    const audit = (await pg.query('SELECT actor, before_record, after_record FROM marketbot_withdrawal_reviews WHERE withdrawal_id=$1 ORDER BY id DESC', [w.id])).rows[0];
    assert.equal(audit.actor, actor);
    assert.equal(audit.before_record.beneficiary_name, 'Recipient');
    assert.equal(audit.after_record.beneficiary_name, 'Updated beneficiary');
    assert.equal(Number((await wallet(w)).frozen), 100);
  });
  await t.test('invalid edits and cancelled requests do not move funds', async () => {
    const w = await seed();
    for (const extra of [{ amount: '0' }, { amount: '1.5' }, { destination: 'IR123' }, { asset: 'USDT' }, { reason: '' }, { amount: '1e3' }]) {
      await assert.rejects(service.review(w.id, 'edit', body(w, extra), actor), { statusCode: 400 });
    }
    await pg.query("UPDATE miniapp_withdrawals SET status='cancelled',updated_at=clock_timestamp() WHERE id=$1", [w.id]);
    await assert.rejects(service.review(w.id, 'approve', body(w), actor), { statusCode: 409 });
    assert.equal(Number((await wallet(w)).frozen), 100);
  });
  await t.test('audit failure rolls back both request and wallet', async () => {
    const w = await seed();
    await pg.query("ALTER TABLE marketbot_withdrawal_reviews ADD CONSTRAINT test_failure CHECK(reason <> 'force rollback')");
    await assert.rejects(service.review(w.id, 'reject', body(w, { reason: 'force rollback' }), actor));
    assert.equal(Number((await wallet(w)).frozen), 100);
    assert.equal((await service.list()).withdrawals.find(r => r.id === w.id).status, 'pending');
    await pg.query('ALTER TABLE marketbot_withdrawal_reviews DROP CONSTRAINT test_failure');
  });
  await t.test('HTTP routes guard writes and support status/search/paging', async () => {
    const app = await buildApp({ pg, redis: {}, auth: ALLOW_ALL, logger: false });
    try {
      const w = await seed();
      const res = await app.inject(`/backoffice/v1/withdrawals?status=pending&q=${w.id}&page_size=10`);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().total, 1);
      assert.equal(res.json().withdrawals[0].amount, '100');
      const blocked = await app.inject({ method: 'POST', url: `/backoffice/v1/withdrawals/${w.id}/approve`, payload: body(w) });
      assert.equal(blocked.statusCode, 403);
      const approved = await app.inject({ method: 'POST', url: `/backoffice/v1/withdrawals/${w.id}/approve`, payload: body(w), headers: { 'x-marketbot-intent': 'withdrawal-review','idempotency-key':randomUUID() } });
      assert.equal(approved.statusCode, 200, approved.body);
      assert.equal((await app.inject('/backoffice/v1/withdrawals?status=invalid')).statusCode, 400);
    } finally { await app.close(); }
    const locked = await buildApp({ pg, redis: {}, auth: { ...ALLOW_ALL, authenticate: async () => null }, logger: false });
    try { assert.equal((await locked.inject('/backoffice/v1/withdrawals')).statusCode, 401); } finally { await locked.close(); }
  });
});
