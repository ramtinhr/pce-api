import { reserveWithEngine } from '../src/shared/infrastructure/p2pEngine.js';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exchangeDb } from './pglite.js';
import { P2P } from '../src/shared/services/p2p.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';
const receipt='data:image/png;base64,iVBORw0KGgo=';

test('portal P2P shares escrow, deadlines and admin review with the Mini App tables',async t=>{
  const pg=await exchangeDb(); t.after(()=>pg.end());
  await pg.query(readFileSync(new URL('./fixtures/p2p-engine.sql',import.meta.url),'utf8'));
  // Run the engine's database routine deterministically after enqueueing. This
  // exercises the real command boundary without a second PGlite connection.
  const query=pg.query;
  pg.query=async (sql,params)=>{
    const result=await query(sql,params);
    if(sql.includes('INSERT INTO public.marketbot_p2p_commands')) {
      await query('SELECT public.marketbot_p2p_process_next()');
    }
    return result;
  };
  const service=new P2P(pg);
  const [receiver,payer,other]=[randomUUID(),randomUUID(),randomUUID()];
  for(const id of [receiver,payer,other]) await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[id,id]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'IRT',10000000)",[receiver]);
  await pg.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,available_after,frozen_after,locked_after,actor)
    SELECT id,user_id,asset,'opening',10000000,10000000,10000000,0,0,'test' FROM exchange.wallets WHERE user_id=$1`,[receiver]);
  const balance=async id=>(await pg.query('SELECT available::float8 AS available,frozen::float8 AS frozen FROM exchange.wallets WHERE user_id=$1',[id])).rows[0] || {available:0,frozen:0};
  let order,payment;
  await t.test('placement is idempotent and freezes exactly once',async()=>{
    const key=randomUUID(), body={amount:'۵٬۰۰۰٬۰۰۰',description:'حساب مقصد بانک'};
    order=(await service.place(receiver,body,key)).order;
    const retry=(await service.place(receiver,body,key)).order;
    assert.equal(order.id,retry.id);
    assert.deepEqual(await balance(receiver),{available:5000000,frozen:5000000});
    await assert.rejects(service.place(receiver,{...body,amount:'1'},key),{statusCode:409});
    await assert.rejects(service.place(other,{amount:'1',description:'مقصد'},randomUUID()),{code:'insufficient_balance'});
    assert.equal((await service.orders(other)).orders.length,0);
  });
  await t.test('market exposes available orders without banking details or own requests',async()=>{
    assert.deepEqual((await service.market(receiver)).orders,[]);
    const offers=(await service.market(payer)).orders;
    assert.equal(offers.length,1);
    assert.equal(offers[0].id,order.id);
    assert.equal(offers[0].remaining,'5000000');
    assert.deepEqual(Object.keys(offers[0]).sort(),['created_at','id','remaining']);
  });
  await t.test('reserve is exclusive and cannot be cancelled by another identity',async()=>{
    payment=(await service.reserve(payer,{amount:'1000000',offer_id:order.id})).payments[0];
    assert.equal(payment.offer_id,order.id);
    assert.deepEqual((await service.market(other)).orders,[]);
    await assert.rejects(service.reserve(other,{amount:'1'}),{code:'market_short'});
    await assert.rejects(service.cancel(other,order.id),{code:'not_found'});
    await assert.rejects(service.cancel(receiver,order.id),{code:'payment_pending'});
    assert.equal((await service.list(other)).payments.length,0);
  });
  await t.test('only payer submits receipt and receiver confirms; credit is once',async()=>{
    await assert.rejects(service.receipt(other,payment.id,{receipt,reference:'BANK1'}),{code:'not_found'});
    await service.receipt(payer,payment.id,{receipt,reference:'BANK1'});
    assert.equal((await balance(payer)).available,0);
    await assert.rejects(service.confirm(payer,payment.id),{code:'not_found'});
    await service.confirm(receiver,payment.id); await service.confirm(receiver,payment.id);
    assert.deepEqual(await balance(payer),{available:1000000,frozen:0});
    assert.equal((await service.list(receiver)).payments[0].role,'receiver');
  });
  await t.test('remaining escrow cancels and cancellation retries do not refund twice',async()=>{
    await service.cancel(receiver,order.id);await service.cancel(receiver,order.id);
    assert.deepEqual(await balance(receiver),{available:9000000,frozen:0});
  });
  const customerAuth={async authenticate(token){return ({r:receiver,p:payer,o:other})[token]?{id:({r:receiver,p:payer,o:other})[token]}:null;}};
  const app=await buildApp({pg,redis:{},auth:ALLOW_ALL,customerAuth,logger:false}); t.after(()=>app.close());
  const request=(method,path,token,payload,headers={})=>app.inject({method,url:'/v1'+path,headers:{authorization:'Bearer '+token,...headers},payload});
  await t.test('gateway-sized receipts and ownership are enforced by customer routes',async()=>{
    assert.equal((await app.inject('/v1/p2p/payments')).statusCode,401);
    assert.equal((await app.inject('/v1/p2p/market')).statusCode,401);
    assert.equal((await request('GET','/p2p/market','p')).statusCode,200);
    const res=await request('POST','/p2p/orders','r',{amount:'2000000',description:'مقصد',userId:other},{'idempotency-key':randomUUID()});
    assert.equal(res.statusCode,200,res.body);
    const id=res.json().order.id;
    assert.equal((await request('GET','/p2p/orders','o')).json().orders.length,0);
    const p=(await request('POST','/p2p/reserve','p',{amount:'1000000'})).json().payments[0];
    assert.equal((await request('POST',`/p2p/payments/${p.id}/receipt`,'o',{receipt,reference:'x'})).statusCode,404);
    assert.equal((await request('POST',`/p2p/payments/${p.id}/receipt`,'p',{receipt:'data:image/png;base64,'+'A'.repeat(100000),reference:'BANK2'})).statusCode,200);
    await pg.query("UPDATE miniapp_p2p_payments SET confirmation_due_at=clock_timestamp()-interval '1 second' WHERE id=$1",[p.id]);
    await service.maintain();
    assert.equal((await request('POST',`/p2p/payments/${p.id}/confirm`,'r')).statusCode,409);
    const list=await app.inject('/backoffice/v1/p2p/payments');
    assert.equal(list.statusCode,200,list.body);
    const review=list.json().payments.find(row=>row.id===p.id);
    assert.ok(review);
    const reviewPath=`/backoffice/v1/p2p/payments/${p.id}/review`;
    assert.equal((await app.inject({method:'POST',url:reviewPath,payload:{decision:'settled',reason:'bank verified',revision:review.revision}})).statusCode,403);
    const approved=await app.inject({method:'POST',url:reviewPath,headers:{'x-marketbot-intent':'p2p-review'},payload:{decision:'settled',reason:'bank verified',revision:review.revision}});
    assert.equal(approved.statusCode,200,approved.body);
    assert.equal((await balance(payer)).available,2000000);
    await service.cancel(receiver,id);
    assert.equal((await balance(receiver)).frozen,0);
  });
  await t.test('expired allocation reopens and accepts no late receipt',async()=>{
    await service.place(receiver,{amount:'1000',description:'مقصد'},randomUUID());
    const p=(await service.reserve(other,{amount:'1000'})).payments[0];
    await pg.query("UPDATE miniapp_p2p_payments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[p.id]);
    await service.maintain();
    await assert.rejects(service.receipt(other,p.id,{receipt,reference:'late'}),{code:'reservation_expired'});
    assert.equal((await service.reserve(payer,{amount:'1000'})).payments.length,1);
  });
  await t.test('wallets equal the ledger; no funds were created',async()=>{
    const rows=(await pg.query(`SELECT w.user_id,w.available::text,w.frozen::text,sum(e.available_delta)::text AS a,sum(e.frozen_delta)::text AS f
      FROM exchange.wallets w JOIN exchange.wallet_entries e ON e.wallet_id=w.id GROUP BY w.user_id,w.available,w.frozen`)).rows;
    for(const row of rows){assert.equal(Number(row.available),Number(row.a));assert.equal(Number(row.frozen),Number(row.f));}
    assert.equal(Number((await pg.query('SELECT sum(available+frozen)::text AS total FROM exchange.wallets')).rows[0].total),10000000);
  });
});

test('P2P rejects malformed grouping, fractional Toman and invalid amounts before querying',()=>{
  const p2p=new P2P({});
  for(const amount of ['1,2','1 2','1.5','-5','1e6','1/2']) {
    assert.throws(()=>p2p.reserve('unused',{amount}),{code:'invalid_amount'});
    assert.throws(()=>p2p.place('unused',{amount,description:'مقصد'},randomUUID()),{code:'invalid_amount'});
  }
});

test('engine timeout cancels pending commands so a later worker cannot reserve funds',async t=>{
  const pg=await exchangeDb(); t.after(()=>pg.end());
  await pg.query(readFileSync(new URL('./fixtures/p2p-engine.sql',import.meta.url),'utf8'));
  const payer=randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[payer,payer]);
  await assert.rejects(reserveWithEngine(pg,payer,'100',null,{timeoutMs:0}),{code:'p2p_engine_unavailable',statusCode:503});
  assert.equal((await pg.query('SELECT status FROM marketbot_p2p_commands')).rows[0].status,'failed');
  assert.equal((await pg.query('SELECT marketbot_p2p_process_next() AS processed')).rows[0].processed,false);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM miniapp_p2p_payments')).rows[0].n,0);
});

test('a committed engine allocation wins the caller timeout race',async t=>{
  const pg=await exchangeDb(); t.after(()=>pg.end());
  await pg.query(readFileSync(new URL('./fixtures/p2p-engine.sql',import.meta.url),'utf8'));
  const payer=randomUUID(),receiver=randomUUID();
  for(const id of [payer,receiver]) await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',[id,id]);
  await pg.query(`INSERT INTO miniapp_rial_offers(exchange_user_id,side,amount,held,method,description)
    VALUES($1,'want',100,100,'p2p','bank')`,[receiver]);
  const query=pg.query;
  pg.query=async(sql,params)=>{
    if(sql.includes("SET status='failed'")) await query('SELECT marketbot_p2p_process_next()');
    return query(sql,params);
  };
  const result=await reserveWithEngine(pg,payer,'100',null,{timeoutMs:0});
  assert.equal(result.payments.length,1);
  assert.equal((await pg.query('SELECT status FROM marketbot_p2p_commands')).rows[0].status,'completed');
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM miniapp_p2p_payments')).rows[0].n,1);
});
