import { enrollCustomer } from './customerFactor.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { exchangeDb } from './pglite.js';
import { CustomerAuth } from '../src/customers/services/auth.js';
import { WithdrawalOtp } from '../src/customers/services/withdrawal-otp.js';
import { CustomerWithdrawals } from '../src/customers/services/withdrawals.js';
import { BankAccounts } from '../src/shared/services/bankAccounts.js';
import { Withdrawals } from '../src/backoffice/services/withdrawals.js';
import { buildApp } from '../src/app.js';

const iban = 'IR820540102680020817909002';
test('customer fiat withdrawal lifecycle protects OTP, ownership and reserved funds', async t => {
  const pg = await exchangeDb(); t.after(() => pg.end());
  const customer = { id: randomUUID(), phone: '+989121234567' };
  await pg.query("INSERT INTO exchange.users(kyc_level,id,username,display_name,phone) VALUES(2,$1::uuid,$1::text,'Customer',$2)", [customer.id,customer.phone]);
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES($1,'IRT',1000)", [customer.id]);
  let code;
  const auth = new CustomerAuth(pg, { secret: 'x'.repeat(32), resendSeconds: 0,
    sms: { configured: true, async sendCode(_phone, value) { code = value; } } });
  const otp = new WithdrawalOtp(pg, auth);
  const bankAccounts = new BankAccounts(pg);
  const service = new CustomerWithdrawals({ pg, otp, bankAccounts });
  const body = () => ({ asset:'IRT',amount:'100',network:null,recipient_type:'other',destination:iban,beneficiary_name:'Recipient',code });
  const balances = async () => (await pg.query("SELECT available::text,frozen::text FROM exchange.wallets WHERE user_id=$1", [customer.id])).rows[0];
  await t.test('login codes cannot authorize withdrawals', async () => {
    await auth.send(customer.phone,'127.0.0.1');
    await assert.rejects(service.create(customer,body()), { code:'otp_missing' });
    assert.equal(Number((await balances()).available),1000);
  });
  await t.test('wrong guesses persist and lock the challenge', async () => {
    await service.sendCode(customer,'127.0.0.1',body());
    for (let i=0;i<5;i++) await assert.rejects(service.create(customer,{...body(),code:code === '000000' ? '111111' : '000000'}), { code:'otp_wrong' });
    await assert.rejects(service.create(customer,body()), { code:'otp_missing' });
  });
  await t.test('OTP binds amount, beneficiary and destination without consuming on mismatch', async () => {
    await service.sendCode(customer,'127.0.0.1',body());
    for (const change of [{amount:'101'}, {beneficiary_name:'Different recipient'}, {destination:'IR251054001989890198765432'}])
      await assert.rejects(service.create(customer,{...body(),...change}), {code:'otp_intent_mismatch'});
    const challenge = (await pg.query('SELECT id,intent_hash FROM marketbot_withdrawal_challenges ORDER BY created_at DESC LIMIT 1')).rows[0];
    await pg.query('UPDATE marketbot_withdrawal_challenges SET intent_hash=NULL WHERE id=$1',[challenge.id]);
    await assert.rejects(service.create(customer,body()), {code:'otp_intent_mismatch'});
    await pg.query('UPDATE marketbot_withdrawal_challenges SET intent_hash=$2 WHERE id=$1',[challenge.id,challenge.intent_hash]);
    const result = await service.create(customer,{...body(),amount:'000100'});
    await service.cancel(customer,result.withdrawal.id);
    await pg.query("UPDATE marketbot_withdrawal_challenges SET created_at=now()-interval '2 hours'");
  });
  let withdrawal;
  await t.test('creation reserves once and cancellation releases once', async () => {
    await service.sendCode(customer,'127.0.0.1',body());
    ({withdrawal} = await service.create(customer,body()));
    assert.equal(Number((await balances()).available),900);
    assert.equal(Number((await balances()).frozen),100);
    await assert.rejects(service.create(customer,body()), { code:'otp_missing' });
    assert.equal((await service.list(customer)).withdrawals.length,2);
    const other = {...customer,id:randomUUID()};
    assert.equal((await service.list(other)).withdrawals.length,0);
    assert.equal((await pg.query('SELECT trim_scale(remaining_amount)::text AS remaining_amount FROM marketbot_wallet_reservations WHERE reference_id=$1',[withdrawal.id])).rows[0].remaining_amount,'100');
    await service.cancel(customer,withdrawal.id);
    await service.cancel(customer,withdrawal.id);
    assert.equal(Number((await balances()).available),1000);
    assert.equal(Number((await balances()).frozen),0);
  });
  await t.test('insufficient funds rolls back OTP consumption and request', async () => {
    await service.sendCode(customer,'127.0.0.1',{...body(),amount:'1001'});
    await assert.rejects(service.create(customer,{...body(),amount:'1001'}), { statusCode:409 });
    const challenge = (await pg.query('SELECT consumed_at FROM marketbot_withdrawal_challenges ORDER BY created_at DESC LIMIT 1')).rows[0];
    assert.equal(challenge.consumed_at, null);
    await service.sendCode(customer,'127.0.0.1',body());
    ({withdrawal} = await service.create(customer,body()));
  });
  await t.test('existing admin workflow can approve and pay customer requests', async () => {
    const admin = new Withdrawals(pg);
    let w = (await admin.list()).withdrawals.find(w => w.id === withdrawal.id);
    w = await admin.review(w.id,'approve',{revision:w.revision,reason:'verified'},'admin:test',randomUUID());
    await assert.rejects(service.cancel(customer,w.id), { statusCode:409 });
    await admin.review(w.id,'paid',{revision:w.revision,reason:'bank receipt'},'admin:test',randomUUID());
    assert.equal(Number((await balances()).frozen),0);
    assert.equal(Number((await balances()).available),900);
  });
  await t.test('saved accounts are owned and snapshotted', async () => {
    const bank = await bankAccounts.add(customer.id,{iban,label:'Bank',holder_name:'Saved recipient'});
    // Advance past the per-hour limit used by previous tests.
    await pg.query("UPDATE marketbot_withdrawal_challenges SET created_at=now()-interval '2 hours'");
    await service.sendCode(customer,'127.0.0.1',{...body(),recipient_type:'saved',bank_account_id:bank.id,destination:undefined,beneficiary_name:undefined});
    await assert.rejects(service.create(customer,{...body(),recipient_type:'saved',bank_account_id:randomUUID(),destination:undefined,beneficiary_name:undefined}), { code:'bank_account_not_found' });
    const savedBody = {...body(),recipient_type:'saved',bank_account_id:bank.id,destination:undefined,beneficiary_name:undefined};
    await pg.query('UPDATE marketbot_bank_accounts SET holder_name=$2 WHERE id=$1',[bank.id,'Changed after SMS']);
    await assert.rejects(service.create(customer,savedBody), {code:'otp_intent_mismatch'});
    await pg.query('UPDATE marketbot_bank_accounts SET holder_name=$2 WHERE id=$1',[bank.id,'Saved recipient']);
    const result = await service.create(customer,savedBody);
    assert.equal(result.withdrawal.destination,iban);
    assert.equal(result.withdrawal.beneficiary_name,'Saved recipient');
  });
  await t.test('HTTP endpoints enforce authentication and match frontend contract', async () => {
    const app = await buildApp({pg,redis:{},logger:false,customerAuth:auth});
    t.after(() => app.close());
    for (const [method,url] of [['GET','/v1/wallet/withdrawals'],['POST','/v1/wallet/withdrawals/otp'],['POST','/v1/wallet/withdrawals'],['POST',`/v1/wallet/withdrawals/${withdrawal.id}/cancel`]])
      assert.equal((await app.inject({method,url})).statusCode,401);
    const verified = await auth.send(customer.phone,'127.0.0.2');
    const session = await auth.verify(verified.challenge_id,code);
    const response = await app.inject({url:'/v1/wallet/withdrawals',headers:{authorization:`Bearer ${session.token}`}});
    assert.equal(response.statusCode,200);
    assert.equal(response.json().withdrawals.length,4);
  });
  await t.test('enrolled customers need both codes for the same withdrawal', async () => {
    const nextCode = await enrollCustomer(t, pg, customer.id);
    await pg.query("UPDATE marketbot_withdrawal_challenges SET created_at=now()-interval '2 hours'");
    await service.sendCode(customer,'127.0.0.1',body());
    const before = await balances();
    await assert.rejects(service.create(customer,body()), {code:'authenticator_required'});
    await assert.rejects(service.create(customer,{...body(),authenticator_code:'bad'}), {code:'authenticator_invalid'});
    assert.deepEqual(await balances(),before);
    const result = await service.create(customer,{...body(),authenticator_code:nextCode()});
    assert.ok(result.withdrawal.id);
  });
});
