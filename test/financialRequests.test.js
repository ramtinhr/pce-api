import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {exchangeDb} from './pglite.js';
import {WalletService} from '../src/shared/services/wallets.js';
import {FinancialRequests, eventResponse} from '../src/shared/services/financialRequests.js';
import {Withdrawals} from '../src/backoffice/services/withdrawals.js';
import {withTransaction} from '../src/shared/infrastructure/db.js';
import {migrateFinancialSchema} from '../src/shared/infrastructure/migrations.js';
import {buildApp} from '../src/app.js';
import {ALLOW_ALL} from './allowAll.js';

const actor='admin:test';
const key=()=>randomUUID();
const body=amount=>({amount,reason:'financial regression'});
async function setup(t,options) {
  const db=await exchangeDb(options);t.after(()=>db.end());
  const id=randomUUID();
  await db.query('INSERT INTO exchange.users(kyc_level,id,username,display_name,is_demo) VALUES(2,$1,$2,$2,true)',[id,id]);
  return {db,id,wallets:new WalletService(db)};
}
const withdrawalSchema=`CREATE TABLE IF NOT EXISTS public.miniapp_withdrawals(id uuid PRIMARY KEY,exchange_user_id uuid,asset text,amount numeric(36,18),
  status text DEFAULT 'pending',destination text DEFAULT 'IR820540102680020817909002',beneficiary_name text DEFAULT 'Receiver',
  network text,note text,bank_account_id uuid,recipient_type text,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now())`;
async function reserveWithdrawal(db,user,amount='100') {
  const id=key();
  await withTransaction(db,async c=>{
    await c.query("INSERT INTO miniapp_withdrawals(id,exchange_user_id,asset,amount,destination,beneficiary_name) VALUES($1,$2,'IRT',$3,'IR820540102680020817909002','Receiver')",[id,user,amount]);
    await c.query('UPDATE exchange.wallets SET available=available-$2::numeric,frozen=frozen+$2::numeric WHERE user_id=$1',[user,amount]);
    await c.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,
      available_after,frozen_after,locked_after,actor,reference_type,reference_id)
      SELECT id,user_id,asset,'freeze',$2::numeric,-$2::numeric,$2::numeric,available,frozen,locked,'miniapp:test','withdrawal',$3
      FROM exchange.wallets WHERE user_id=$1`,[user,amount,id]);
  });
  return id;
}

test('durable wallet identities replay across service instances and reject every financial payload change',async t=>{
  const {db,id,wallets}=await setup(t);
  const request=key();
  const first=await wallets.credit(id,'USDT',{...body('100.00000000'),reference_type:'deposit',reference_id:'tx1'},actor,request);
  await wallets.credit(id,'USDT',body('1'),actor,key());
  const restarted=new WalletService(db);
  const replay=await restarted.credit(id,'USDT',{...body('00100'),reference_type:'deposit',reference_id:'tx1'},actor,request);
  assert.equal(replay.replayed,true);
  assert.equal(replay.entry.id,first.entry.id);
  assert.equal(replay.wallet.available,'100','replay returns original response, not a new snapshot');
  for(const changed of [{amount:'99'},{reference_id:'tx2'},{reason:'different'}, {reference_type:'adjustment'}]) {
    await assert.rejects(restarted.credit(id,'USDT',{...body('100'),reference_type:'deposit',reference_id:'tx1',...changed},actor,request),{statusCode:409});
  }
  const hold=await wallets.freeze(id,'USDT',body('20'),actor,key());
  const debitKey=key();
  await wallets.debit(id,'USDT',body('5'),actor,debitKey);
  await assert.rejects(wallets.debit(id,'USDT',{...body('5'),source:'frozen',reservation_id:hold.reservation.id},actor,debitKey),{statusCode:409});
  await assert.rejects(wallets.credit(id,'USDT',body('1'),actor),{statusCode:400});
  assert.equal((await wallets.get(id,'USDT')).available,'76');
});

test('admin releases cannot consume withdrawals; database also protects against legacy writers',async t=>{
  const {db,id,wallets}=await setup(t);
  await db.query(withdrawalSchema);
  await wallets.credit(id,'IRT',body('200'),actor,key());
  const withdrawal=await reserveWithdrawal(db,id);
  const admin=await wallets.freeze(id,'IRT',body('20'),actor,key());
  const held=(await db.query("SELECT id FROM marketbot_wallet_reservations WHERE purpose='withdrawal' AND reference_id=$1",[withdrawal])).rows[0].id;
  await assert.rejects(wallets.unfreeze(id,'IRT',body('10'),actor,key()),{statusCode:400});
  await assert.rejects(wallets.unfreeze(id,'IRT',{...body('10'),reservation_id:held},actor,key()),{statusCode:409});
  await assert.rejects(wallets.unfreeze(id,'IRT',{...body('21'),reservation_id:admin.reservation.id},actor,key()),{statusCode:409});
  const release=await wallets.unfreeze(id,'IRT',{...body('20'),reservation_id:admin.reservation.id},actor,key());
  assert.equal(release.reservation.remaining_amount,'0');
  assert.equal(release.reservation.released_amount,'20');
  await assert.rejects(db.query('UPDATE exchange.wallets SET frozen=frozen-1 WHERE user_id=$1',[id]),{constraint:'marketbot_reservation_coverage'});
  assert.equal((await wallets.get(id,'IRT')).frozen,'100');
  // A legacy writer must not partially release a hold and mark the whole request cancelled.
  await assert.rejects(withTransaction(db,async c=>{
    await c.query('UPDATE exchange.wallets SET available=available+99,frozen=frozen-99 WHERE user_id=$1',[id]);
    await c.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,
      available_after,frozen_after,locked_after,actor,reference_type,reference_id)
      SELECT id,user_id,asset,'unfreeze',99,99,-99,available,frozen,locked,'miniapp:test','withdrawal',$2
      FROM exchange.wallets WHERE user_id=$1`,[id,withdrawal]);
    await c.query("UPDATE miniapp_withdrawals SET status='cancelled' WHERE id=$1",[withdrawal]);
  }),{constraint:'marketbot_withdrawal_reservation_state'});
  assert.equal((await wallets.get(id,'IRT')).frozen,'100');
  // Simulate the existing Mini App cancellation protocol, including its ledger reference.
  await withTransaction(db,async c=>{
    await c.query('SELECT id FROM miniapp_withdrawals WHERE id=$1 FOR UPDATE',[withdrawal]);
    await c.query('UPDATE exchange.wallets SET available=available+100,frozen=frozen-100 WHERE user_id=$1',[id]);
    await c.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,
      available_after,frozen_after,locked_after,actor,reference_type,reference_id)
      SELECT id,user_id,asset,'unfreeze',100,100,-100,available,frozen,locked,'miniapp:test','withdrawal',$2
      FROM exchange.wallets WHERE user_id=$1`,[id,withdrawal]);
    await c.query("UPDATE miniapp_withdrawals SET status='cancelled' WHERE id=$1",[withdrawal]);
  });
  assert.equal((await wallets.get(id,'IRT')).available,'200');
  assert.equal((await db.query('SELECT remaining_amount::text FROM marketbot_wallet_reservations WHERE id=$1',[held])).rows[0].remaining_amount,'0.000000000000000000');
});

test('withdrawal approval/payment retries return original results and consume only their reservation',async t=>{
  const {db,id,wallets}=await setup(t);
  await db.query(withdrawalSchema);
  await wallets.credit(id,'IRT',body('250'),actor,key());
  const withdrawal=await reserveWithdrawal(db,id);
  await wallets.freeze(id,'IRT',body('30'),actor,key());
  const review=new Withdrawals(db);
  const initial=(await review.list()).withdrawals[0];
  const approvalKey=key();
  const approval={revision:initial.revision,reason:'verified'};
  const approved=await review.review(withdrawal,'approve',approval,actor,approvalKey);
  assert.deepEqual(await review.review(withdrawal,'approve',approval,actor,approvalKey),JSON.parse(JSON.stringify(approved)));
  const paidKey=key(),payment={revision:approved.revision,reason:'BANK-123'};
  const paid=await review.review(withdrawal,'paid',payment,actor,paidKey);
  assert.equal(paid.status,'paid');
  assert.equal((await new Withdrawals(db).review(withdrawal,'paid',payment,actor,paidKey)).status,'paid');
  await assert.rejects(review.review(withdrawal,'paid',{...payment,reason:'BANK-456'},actor,paidKey),{statusCode:409});
  assert.equal((await wallets.get(id,'IRT')).frozen,'30');
  assert.equal((await db.query("SELECT consumed_amount::text FROM marketbot_wallet_reservations WHERE reference_id=$1",[withdrawal])).rows[0].consumed_amount,'100.000000000000000000');
});

test('faucet is one atomic identified operation; changing books does not change a replay',async t=>{
  const {db,id,wallets}=await setup(t);
  const request=key();
  const first=await wallets.faucet(id,'USDT_IRT','10','1000',actor,request);
  assert.deepEqual(await wallets.faucet(id,'USDT_IRT','20','1000',actor,request),JSON.parse(JSON.stringify(first)));
  assert.equal((await wallets.get(id,'USDT')).available,'10');
  const user=key();await db.query('INSERT INTO exchange.users(id,username,display_name) VALUES($1,$2,$2)',[user,user]);
  await db.query("INSERT INTO exchange.wallets(user_id,asset,status) VALUES($1,'USDT','closed')",[user]);
  await assert.rejects(wallets.faucet(user,'USDT_IRT','10','1000',actor,key()));
  assert.deepEqual((await wallets.list(user)).map(w=>w.asset),['USDT'],'first credit rolled back when second failed');
});

test('lost order responses reconcile after restart without a second dispatch',async t=>{
  const {db,id}=await setup(t);
  const requests=new FinancialRequests(db),request=key();
  const payload={user_id:id,symbol:'USDT_IRT',side:'buy',price:'1',quantity:'2',actor};
  let calls=0,orderId;
  const send=async receipt=>{
    calls++;orderId=receipt.order_id;
    await db.query(`INSERT INTO exchange.orders(id,user_id,symbol,side,price,quantity,status,created_at,updated_at)
      VALUES($1,$2,'USDT_IRT','buy',1,2,'open',now(),now())`,[orderId,id]);
    throw Object.assign(new Error('lost response'),{statusCode:504});
  };
  const unknown=await requests.external(request,payload,send);
  assert.equal(unknown.status,202);
  const recovered=await new FinancialRequests(db).external(request,payload,send);
  assert.equal(recovered.status,200);
  assert.equal(recovered.body.order.id,orderId);
  assert.equal(calls,1);
  await assert.rejects(requests.external(request,{...payload,quantity:'3'},send),{statusCode:409});
});

test('competing retries while a command is in flight never redispatch; late rejection is durable',async t=>{
  const {db}=await setup(t);
  const requests=new FinancialRequests(db),request=key();
  let entered,finish;const started=new Promise(r=>entered=r),answer=new Promise(r=>finish=r);
  let calls=0,receipt;
  const first=requests.external(request,{quantity:'1'},async r=>{calls++;receipt=r;entered();return answer;});
  await started;
  const pending=await new FinancialRequests(db).external(request,{quantity:'1'},()=>{throw new Error('must not dispatch');});
  assert.equal(pending.status,202);assert.equal(calls,1);
  const event={command_id:receipt.command_id,rejected_reason:'insufficient_balance',orders:[],trades:[]};
  await requests.recordEvent(event);
  finish(eventResponse(event,201,receipt.id));
  assert.equal((await first).status,409);
  assert.equal((await new FinancialRequests(db).external(request,{quantity:'1'},()=>assert.fail('redispatched'))).status,409);
});

test('HTTP order identities and request polling survive a bridge timeout',async t=>{
  const {db,id}=await setup(t);
  class Bridge extends EventEmitter {
    status(){return {connected:true};} symbols(){return [];} depth(){return null;} tradingMode(){return 'demo';}
    async place(value){this.sent=value;throw Object.assign(new Error('timeout'),{statusCode:504});}
  }
  const bridge=new Bridge();const app=await buildApp({pg:db,redis:{},exchange:bridge,auth:ALLOW_ALL,logger:false});t.after(()=>app.close());
  const payload={user_id:id,symbol:'USDT_IRT',side:'buy',price:'1',quantity:'1'};
  const headers={'x-marketbot-intent':'market-order','idempotency-key':key()};
  assert.equal((await app.inject({method:'POST',url:'/backoffice/v1/exchange/orders',headers:{'x-marketbot-intent':'market-order'},payload})).statusCode,400);
  const first=await app.inject({method:'POST',url:'/backoffice/v1/exchange/orders',headers,payload});assert.equal(first.statusCode,202);
  const receipt=first.json();
  const poll=await app.inject(`/backoffice/v1/exchange/order-requests/${receipt.request_id}`);assert.equal(poll.json().status,'unknown');
  const duplicate=await app.inject({method:'POST',url:'/backoffice/v1/exchange/orders',headers,payload});
  assert.equal(duplicate.json().order_id,receipt.order_id);
});

test('migration adopts only reconciled active withdrawals and is repeatable',async t=>{
  const {db,id}=await setup(t,{migrate:false});
  await db.query(withdrawalSchema);
  await db.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'IRT',200)",[id]);
  await reserveWithdrawal(db,id);
  await migrateFinancialSchema(db);await migrateFinancialSchema(db);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marketbot_wallet_reservations')).rows[0].n,1);
});

test('migration refuses to invent reservation ownership when legacy history is missing',async t=>{
  const {db,id}=await setup(t,{migrate:false});await db.query(withdrawalSchema);
  await db.query("INSERT INTO exchange.wallets(user_id,asset,frozen) VALUES($1,'IRT',100)",[id]);
  await db.query("INSERT INTO miniapp_withdrawals(id,exchange_user_id,asset,amount,destination) VALUES($1,$2,'IRT',100,'IR820540102680020817909002')",[key(),id]);
  await assert.rejects(migrateFinancialSchema(db),/do not reconcile/);
  assert.equal((await db.query("SELECT to_regclass('public.marketbot_wallet_reservations') AS table_name")).rows[0].table_name,null);
});

test('a proven pre-dispatch failure can retry with the same stored command and order IDs',async t=>{
  const {db}=await setup(t),requests=new FinancialRequests(db),request=key();
  let original;
  const first=await requests.external(request,{quantity:'1'},async row=>{
    original=row;
    throw Object.assign(new Error('Kafka not configured'),{notDispatched:true});
  });
  assert.equal(first.status,503);assert.equal(first.body.status,'prepared');
  const retried=await new FinancialRequests(db).external(request,{quantity:'1'},async row=>{
    assert.equal(row.command_id,original.command_id);assert.equal(row.order_id,original.order_id);
    return {status:201,body:{order_id:row.order_id}};
  });
  assert.equal(retried.status,201);
});
