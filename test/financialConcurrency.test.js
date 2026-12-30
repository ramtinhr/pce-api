import {Jobs} from '../src/shared/jobs/store.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import pg from 'pg';
import {allocateHdAddress} from '../src/shared/infrastructure/hd-wallet/hdAddresses.js';
import { fixtureHdAddress } from './hdFixture.js';
import {WalletService} from '../src/shared/services/wallets.js';
import {FinancialRequests} from '../src/shared/services/financialRequests.js';
import {migrateFinancialSchema} from '../src/shared/infrastructure/migrations.js';

test('real Postgres serializes duplicate requests, competing debits and reservation releases',{
  skip:!process.env.TEST_DATABASE_URL && 'Set TEST_DATABASE_URL to a dedicated empty PostgreSQL test database',
},async t=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:8,connectionTimeoutMillis:3000});
  t.after(()=>pool.end());
  const existing=await pool.query("SELECT to_regclass('exchange.users') AS users,to_regclass('public.marketbot_financial_requests') AS requests");
  assert.equal(existing.rows[0].users,null,'integration test requires an empty dedicated database');
  assert.equal(existing.rows[0].requests,null,'integration test requires an empty dedicated database');
  await pool.query(readFileSync(new URL('./fixtures/exchange-schema.sql',import.meta.url),'utf8'));
  await migrateFinancialSchema(pool);
  const jobs=new Jobs(pool);
  const cleanupId=await jobs.enqueue(pool,'cleanup',randomUUID());
  const owners=await Promise.all(Array.from({length:6},()=>jobs.claim(cleanupId,'maintenance')));
  assert.equal(owners.filter(Boolean).length,1);
  assert.equal(await jobs.finish(owners.find(Boolean),'completed'),true);
  const identity=(await fixtureHdAddress({network:'BTC'})).address;
  await pool.query('INSERT INTO marketbot_hd_wallets(id,identity_address,enabled) VALUES($1,$2,true)',['concurrency-wallet',identity]);
  let derivations=0;
  const derive=async ({walletId,network,index})=>{derivations++;return {...await fixtureHdAddress({network,index}),walletId,identityAddress:identity,scheme:'trust-core-mainnet-v1'};};
  const allocation={walletId:'concurrency-wallet',network:'BTC',ownerId:'owner-one'};
  const addresses=await Promise.all(Array.from({length:4},()=>allocateHdAddress(pool,allocation,derive)));
  assert.equal(new Set(addresses.map(a=>a.address)).size,1);
  assert.equal(derivations,1);
  const competing=await Promise.all(['two','three'].map(ownerId=>allocateHdAddress(pool,{...allocation,ownerId},derive)));
  assert.deepEqual(competing.map(a=>a.child_index).sort(),[1,2]);
  // This test deliberately leaves its isolated DB for failure inspection. CI
  // creates a fresh disposable database; never point it at an application DB.
  const id=randomUUID(),wallets=new WalletService(pool),actor='admin:integration';
  await pool.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[id,id]);
  const duplicateKey=randomUUID();
  const duplicates=await Promise.all([1,2].map(()=>wallets.credit(id,'USDT',{amount:'100',reason:'seed'},actor,duplicateKey)));
  assert.deepEqual(duplicates.map(r=>r.replayed).sort(),[false,true]);
  assert.equal(duplicates[0].entry.id,duplicates[1].entry.id);
  const debits=await Promise.allSettled([1,2].map(()=>wallets.debit(id,'USDT',{amount:'80',reason:'competing debit'},actor,randomUUID())));
  assert.equal(debits.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await wallets.get(id,'USDT')).available,'20');
  await wallets.credit(id,'USDT',{amount:'100',reason:'hold funding'},actor,randomUUID());
  const hold=await wallets.freeze(id,'USDT',{amount:'50',reason:'hold'},actor,randomUUID());
  const releases=await Promise.allSettled([1,2].map(()=>wallets.unfreeze(id,'USDT',{amount:'30',reason:'competing release',reservation_id:hold.reservation.id},actor,randomUUID())));
  assert.equal(releases.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await wallets.get(id,'USDT')).frozen,'20');
  const requests=new FinancialRequests(pool),key=randomUUID();
  let entered,finish,calls=0;const started=new Promise(r=>entered=r),answer=new Promise(r=>finish=r);
  const first=requests.external(key,{user_id:id},async()=>{calls++;entered();return answer;});
  await started;
  const second=await requests.external(key,{user_id:id},()=>assert.fail('duplicate dispatch'));
  assert.equal(second.status,202);assert.equal(calls,1);
  finish({status:409,body:{reason:'test_rejection'}});assert.equal((await first).status,409);
  const rows=(await pool.query(`SELECT w.id FROM exchange.wallets w LEFT JOIN exchange.wallet_entries e ON e.wallet_id=w.id
    GROUP BY w.id,w.available,w.frozen,w.locked HAVING w.available<>sum(e.available_delta) OR w.frozen<>sum(e.frozen_delta) OR w.locked<>sum(e.locked_delta)`)).rows;
  assert.deepEqual(rows,[]);
});
