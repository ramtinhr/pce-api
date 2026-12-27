import { enrollCustomer } from './customerFactor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { CryptoFunding } from '../src/shared/services/cryptoFunding.js';
import { WithdrawalValuation } from '../src/shared/services/withdrawalLimits.js';

const now=1700000000000;
const ticker=(bid,ask=bid,age=0)=>({BestBid:bid,BestAsk:ask,Timestamp:new Date(now-age).toISOString()});
const usdt={asset:'USDT',decimals:18};
const eth={asset:'ETH',decimals:18};

test('200 USDT boundary uses exact arithmetic and rounds up fractional risk',async()=>{
  const value=new WithdrawalValuation();
  assert.equal((await value.quote(usdt,200n*10n**18n)).value,'200.000000000000000000');
  await assert.rejects(value.quote(usdt,200n*10n**18n+1n),{statusCode:422});
  const prices={get:async()=>({first:ticker('2000'),second:ticker('1999','2001')})};
  const valuation=new WithdrawalValuation(prices,{clock:()=>now});
  assert.equal((await valuation.quote(eth,10n**16n)).value,'20.010000000000000000');
  await assert.rejects(valuation.quote(eth,10n**17n),{statusCode:422});
});

test('uses fresh conservative cross rates and refuses stale or missing prices',async()=>{
  const prices={get:async symbol=>{
    if(symbol==='ETH_IRT')return{venue:ticker('100000000','100000000')};
    if(symbol==='USDT_IRT')return{venue:ticker('50000','50001')};
    throw new Error('missing direct pair');
  }};
  const valuation=new WithdrawalValuation(prices,{clock:()=>now});
  const q=await valuation.quote(eth,10n**17n);
  assert.equal(q.value,'200.000000000000000000');assert.equal(q.source.kind,'cross');
  const stale=new WithdrawalValuation({get:async()=>({venue:ticker('1','1',30001)})},{clock:()=>now});
  await assert.rejects(stale.quote(eth,1n),{statusCode:503});
  const future=new WithdrawalValuation({get:async()=>({venue:ticker('1','1',-6000)})},{clock:()=>now});
  await assert.rejects(future.quote(eth,1n),{statusCode:503});
  // Scientific notation for low-priced tokens is supported without floating arithmetic.
  const shib=new WithdrawalValuation({get:async()=>({venue:ticker('1e-5','2e-5')})},{clock:()=>now});
  assert.equal((await shib.quote({asset:'SHIB',decimals:18},10n**24n)).value,'20.000000000000000000');
});

test('per-user daily budget is shared across networks/assets, survives retries and releases cancelled holds',async t=>{
  const db=await exchangeDb();t.after(()=>db.end());
  const user=randomUUID(),other=randomUUID();
  for(const id of [user,other]){
    await db.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[id,id]);
    for(const asset of ['USDT','USDC'])await db.query('INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,$2,10000)',[id,asset]);
  }
  const nextCode = await enrollCustomer(t, db, user);
  const funding=new CryptoFunding(db,{}, {verifier:{enabled:()=>true},validateAddress:async()=>true,
    valuation:new WithdrawalValuation({get:async()=>({venue:ticker('1')})},{clock:()=>now})});
  // Isolate financial limits from the independent six-attempts/minute abuse throttle.
  funding.throttle=async()=>{};
  const body=i=>({authenticator_code:nextCode(),asset:i%2?'USDC':'USDT',network:i%2?'ERC20':'BEP20',amount:'200',destination:'0x'+'a'.repeat(40)});
  const withdrawals=[];
  for(let i=0;i<10;i++){
    const key=randomUUID(),w=(await funding.withdraw(user,body(i),key)).withdrawal;
    withdrawals.push(w);
    assert.equal((await funding.withdraw(user,body(i),key)).withdrawal.id,w.id);
  }
  const frozen=async()=> (await db.query('SELECT sum(frozen)::text AS value FROM exchange.wallets WHERE user_id=$1',[user])).rows[0].value;
  const before=await frozen();
  await assert.rejects(funding.withdraw(user,{...body(0),amount:'0.000000000000000001'},randomUUID()),{statusCode:422});
  assert.equal(await frozen(),before);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marketbot_crypto_withdrawals WHERE user_id=$1',[user])).rows[0].n,10);
  const otherCode = await enrollCustomer(t, db, other);
  assert.ok((await funding.withdraw(other,{...body(0),authenticator_code:otherCode()},randomUUID())).withdrawal.id);
  // Pending requests cannot be stockpiled by aging their creation timestamp.
  await db.query("UPDATE marketbot_crypto_withdrawals SET created_at=now()-interval '2 days' WHERE user_id=$1",[user]);
  await assert.rejects(funding.withdraw(user,body(0),randomUUID()),{statusCode:422});
  await funding.cancel(user,withdrawals[0].id,randomUUID());
  assert.ok((await funding.withdraw(user,body(0),randomUUID())).withdrawal.id);
  await assert.rejects(db.query('UPDATE marketbot_crypto_withdrawals SET limit_usdt_value=1 WHERE id=$1',[withdrawals[1].id]),/immutable/);
});

test('missing non-USDT price refuses withdrawal without creating a hold',async t=>{
  const db=await exchangeDb();t.after(()=>db.end());const user=randomUUID();
  await db.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[user,user]);
  await db.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'ETH',1)",[user]);
  const nextCode = await enrollCustomer(t, db, user);
  const funding=new CryptoFunding(db,{}, {verifier:{enabled:()=>true},validateAddress:async()=>true});
  await assert.rejects(funding.withdraw(user,{authenticator_code:nextCode(),asset:'ETH',network:'ERC20',amount:'0.01',destination:'0x'+'a'.repeat(40)},randomUUID()),{statusCode:503});
  assert.equal((await db.query('SELECT frozen::text FROM exchange.wallets WHERE user_id=$1',[user])).rows[0].frozen,'0.000000000000000000');
});
