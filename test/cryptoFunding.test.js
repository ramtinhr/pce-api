import { enrollCustomer } from './customerFactor.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { CryptoFunding } from '../src/shared/services/cryptoFunding.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';

const destination = '0x'+'a'.repeat(40), txId = '0x'+'b'.repeat(64);
const evidence = (amount='1.000000000000000001',index='log:0') => ({amount,units:amount.replace('.',''),timestamp:Math.floor(Date.now()/1000),block_id:'block',confirmations:100,transfers:[{index,units:amount.replace('.','')}]});
const wire = value => JSON.parse(JSON.stringify(value));
const reviewBody = w => ({revision:w.revision,reason:'verified by operator'});

test('customer crypto funding: exact credits, isolation, reservations, payout proof and rollback',async t => {
  const pg = await exchangeDb(); t.after(() => pg.end());
  const user = randomUUID(), other = randomUUID();
  for (const id of [user,other]) await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(0,$1::uuid,$1::text,$1::text)',[id]);
  await pg.query(`INSERT INTO marketbot_hd_wallets(id,scheme,identity_address,enabled) VALUES('beta','trust-core-mainnet-v1','identity',true)`);
  await pg.query(`INSERT INTO marketbot_hd_addresses(wallet_id,network,owner_id,child_index,derivation_path,address,created_at)
    VALUES('beta','BEP20',$1,0,'path',$2,now()-interval '1 day')`,[user,destination]);
  let answer=evidence(), calls=0;
  const verifier={enabled:()=>true,async verify(){calls++;return answer;}};
  const service = new CryptoFunding(pg,{walletId:'beta'},{verifier,validateAddress:async()=>true});
  const resetLimit=()=>pg.query('DELETE FROM marketbot_crypto_limits');
  const balance=async()=> (await pg.query("SELECT available::text,frozen::text FROM exchange.wallets WHERE user_id=$1 AND asset='USDT'",[user])).rows[0];
  await t.test('deposit credits exact on-chain amount and replays without nodes',async()=>{
    const key=randomUUID(),body={asset:'USDT',network:'BEP20',tx_id:txId};
    const first=await service.deposit(user,body,key);
    assert.equal(first.deposit.amount,'1.000000000000000001');
    assert.equal((await balance()).available,'1.000000000000000001');
    assert.deepEqual(await service.deposit(user,body,key),wire(first));
    assert.equal(calls,1);
    assert.equal((await service.deposit(user,body,randomUUID())).deposit.id,first.deposit.id);
    assert.equal(calls,1);
    await assert.rejects(service.deposit(other,body,randomUUID()),{statusCode:409});
    assert.equal((await service.deposits(other)).deposits.length,0);
    await assert.rejects(service.deposit(user,{...body,amount:'100'},randomUUID()),{statusCode:400});
  });
  await t.test('wrong, old and already-used evidence never credits',async()=>{
    await resetLimit();
    const body={asset:'USDT',network:'BEP20',tx_id:'0x'+'c'.repeat(64)};
    answer={...evidence(),timestamp:1};
    await assert.rejects(service.deposit(user,body,randomUUID()),{statusCode:422});
    answer=evidence();
    // Same network/tx/output cannot be reclaimed, including a different asset.
    await assert.rejects(service.deposit(user,{asset:'BNB',network:'BEP20',tx_id:txId},randomUUID()),{statusCode:409});
    assert.equal((await balance()).available,'1.000000000000000001');
    assert.equal((await service.deposits(user)).deposits.length,1);
  });
  await t.test('ledger failure rolls back the deposit, unique claims and balance together',async()=>{
    await resetLimit();
    await pg.query("ALTER TABLE exchange.wallet_entries ADD CONSTRAINT test_credit_failure CHECK(reference_type <> 'deposit') NOT VALID");
    await assert.rejects(service.deposit(user,{asset:'USDT',network:'BEP20',tx_id:'0x'+'f'.repeat(64)},randomUUID()));
    assert.equal((await service.deposits(user)).deposits.length,1);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM marketbot_crypto_transfers')).rows[0].n,1);
    assert.equal((await balance()).available,'1.000000000000000001');
    await pg.query('ALTER TABLE exchange.wallet_entries DROP CONSTRAINT test_credit_failure');
  });
  let w, nextCode;
  await pg.query('UPDATE exchange.users SET kyc_level=2 WHERE id=ANY($1::uuid[])', [ [user, other] ]);
  await t.test('withdrawal reserves exact funds; users cannot cancel someone else',async()=>{
    await resetLimit();
    const body={asset:'USDT',network:'BEP20',amount:'0.500000000000000001',destination:'0x'+'d'.repeat(40)};
    const key=randomUUID();
    await assert.rejects(service.withdraw(user,body,key),{code:'authenticator_not_enabled'});
    nextCode = await enrollCustomer(t, pg, user);
    await assert.rejects(service.withdraw(user,body,key),{code:'authenticator_required'});
    await assert.rejects(service.withdraw(user,{...body,authenticator_code:'bad'},key),{code:'authenticator_invalid'});
    assert.equal((await balance()).frozen,'0.000000000000000000');
    await resetLimit();
    const authenticator_code = nextCode();
    w=(await service.withdraw(user,{...body,authenticator_code},key)).withdrawal;
    await assert.rejects(service.withdraw(user,{...body,authenticator_code},randomUUID()),{code:'authenticator_invalid'});
    body.authenticator_code = nextCode();
    assert.deepEqual(await service.withdraw(user,body,key),wire({withdrawal:w}));
    assert.equal((await balance()).available,'0.500000000000000000');
    assert.equal((await balance()).frozen,'0.500000000000000001');
    await assert.rejects(service.cancel(other,w.id,randomUUID()),{statusCode:404});
    await assert.rejects(service.withdraw(user,{...body,amount:'1'},randomUUID()),{statusCode:409});
    await assert.rejects(service.withdraw(user,{...body,destination},randomUUID()),{statusCode:400});
  });
  await t.test('cancel releases once and rolls back if reservation becomes inconsistent',async()=>{
    await service.cancel(user,w.id,randomUUID());
    assert.equal((await balance()).frozen,'0.000000000000000000');
    assert.equal((await balance()).available,'1.000000000000000001');
    await assert.rejects(service.cancel(user,w.id,randomUUID()),{statusCode:409});
    await assert.rejects(pg.query("UPDATE marketbot_crypto_withdrawals SET status='processing' WHERE id=$1",[w.id]),/inconsistent/);
  });
  await t.test('processing cannot refund; paid requires exact payout and cannot reuse proof',async()=>{
    await resetLimit();
    w=(await service.withdraw(user,{authenticator_code:nextCode(),asset:'USDT',network:'BEP20',amount:'1.000000000000000001',destination:'0x'+'d'.repeat(40)},randomUUID())).withdrawal;
    answer=evidence(); // Payout evidence must follow the new withdrawal's timestamp.
    const before=w;
    await pg.query("UPDATE exchange.users SET status='suspended' WHERE id=$1",[user]);
    await assert.rejects(service.review(w.id,'approve',reviewBody(w),'admin:test',randomUUID()),{statusCode:403});
    await pg.query("UPDATE exchange.users SET status='active' WHERE id=$1",[user]);
    w=(await service.review(w.id,'approve',reviewBody(w),'admin:test',randomUUID())).withdrawal;
    await assert.rejects(service.review(w.id,'reject',reviewBody(w),'admin:test',randomUUID()),{statusCode:409});
    await assert.rejects(service.cancel(user,w.id,randomUUID()),{statusCode:409});
    await assert.rejects(service.review(w.id,'paid',{...reviewBody(before),tx_id:txId},'admin:test',randomUUID()),{statusCode:409});
    answer=evidence('2.000000000000000001');
    const payoutTx='0x'+'e'.repeat(64);
    await assert.rejects(service.review(w.id,'paid',{...reviewBody(w),tx_id:payoutTx},'admin:test',randomUUID()),{statusCode:422});
    answer=evidence();
    await assert.rejects(service.review(w.id,'paid',{...reviewBody(w),tx_id:txId},'admin:test',randomUUID()),{statusCode:409});
    const key=randomUUID(),body={...reviewBody(w),tx_id:payoutTx};
    const paid=await service.review(w.id,'paid',body,'admin:test',key);
    assert.equal(paid.withdrawal.status,'paid');
    assert.deepEqual(await service.review(w.id,'paid',body,'admin:test',key),wire(paid));
    assert.equal((await balance()).frozen,'0.000000000000000000');
    assert.equal((await balance()).available,'0.000000000000000000');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM marketbot_crypto_reviews WHERE withdrawal_id=$1',[w.id])).rows[0].n,2);
  });
  await t.test('failed verification consumes the durable rate limit without crediting',async()=>{
    await resetLimit();
    answer={...evidence(),timestamp:1};
    const body={asset:'USDT',network:'BEP20',tx_id:'0x'+'9'.repeat(64)};
    for(let i=0;i<6;i++) await assert.rejects(service.deposit(user,body,randomUUID()),{statusCode:422});
    await assert.rejects(service.deposit(user,body,randomUUID()),{statusCode:429});
    assert.equal((await service.deposits(user)).deposits.length,1);
    assert.equal((await balance()).available,'0.000000000000000000');
  });
  await t.test('HTTP ownership comes from bearer credentials; admin review requires intent',async()=>{
    const app=await buildApp({pg,redis:{},logger:false,auth:ALLOW_ALL,cryptoFunding:service,customerAuth:{authenticate:async token=>token==='customer'?{id:user}:null}});
    t.after(()=>app.close());
    assert.equal((await app.inject('/v1/crypto/deposits')).statusCode,401);
    assert.equal((await app.inject({url:'/v1/crypto/deposits',headers:{authorization:'Bearer customer'}})).json().deposits.length,1);
    assert.equal((await app.inject({method:'POST',url:`/backoffice/v1/crypto/withdrawals/${w.id}/paid`,payload:{}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/v1/crypto/withdrawals',headers:{authorization:'Bearer customer'},payload:{user_id:other}})).statusCode,400);
  });
});

test('asset flags explain an unconfigured wallet service and never claim deposit readiness',async()=>{
  const verifier={enabled:()=>true};
  const disabled=new CryptoFunding({}, {walletId:'existing-wallet'}, {verifier});
  const assets=(await disabled.assets()).assets;
  assert.ok(assets.every(asset=>!asset.deposit_enabled&&asset.withdrawal_enabled&&asset.deposit_disabled_reason==='wallet_process_not_configured'));
  const stopped=new CryptoFunding({}, {walletId:'existing-wallet',socketPath:'/nonexistent-wallet-readiness.sock'}, {verifier});
  assert.ok((await stopped.assets()).assets.every(asset=>!asset.deposit_enabled&&asset.deposit_disabled_reason==='wallet_process_unavailable'));
});

test('deposits become ready only with a live private socket and enabled registration',async t=>{
  const {mkdtemp,chmod,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {createServer}=await import('node:net');
  const directory=await mkdtemp(join(tmpdir(),'funding-ready-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const socketPath=join(directory,'wallet.sock');
  const server=createServer(socket=>socket.end());
  await new Promise(resolve=>server.listen(socketPath,resolve));await chmod(socketPath,0o600);
  t.after(()=>server.listening?new Promise(resolve=>server.close(resolve)):undefined);
  let enabled=false;
  const pg={query:async()=>({rows:[{enabled,scheme:'trust-core-mainnet-v1',identity_address:'public-recovery-identity'}]})};
  const service=new CryptoFunding(pg,{walletId:'existing-wallet',socketPath},{verifier:{enabled:()=>true}});
  assert.ok((await service.assets()).assets.every(a=>!a.deposit_enabled&&a.deposit_disabled_reason==='wallet_not_enabled'));
  enabled=true;
  assert.ok((await service.assets()).assets.every(a=>a.deposit_enabled&&a.deposit_disabled_reason===null));
  await new Promise(resolve=>server.close(resolve));
  assert.ok((await service.assets()).assets.every(a=>!a.deposit_enabled&&a.deposit_disabled_reason==='wallet_process_unavailable'));
});
