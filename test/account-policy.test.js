import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exchangeDb } from './pglite.js';
import { buildApp } from '../src/app.js';

test('VIP allowance respects KYC, fees are snapshotted and cancelled withdrawals refund once', async t => {
  const pg = await exchangeDb();
  const { rows: [user] } = await pg.query("INSERT INTO exchange.users(username,display_name) VALUES('rules','Rules') RETURNING id");
  const app = await buildApp({ pg, redis: {}, logger: false, auth: { authenticate: async () => ({ username: 'staff' }) },
    customerAuth: { authenticate: async () => user } });
  t.after(async () => { await app.close(); await pg.end(); });
  const put = async (url, payload) => {
    const response = await app.inject({ method: 'PUT', url: '/backoffice/v1' + url, payload,
      headers: { cookie: 'mb_backoffice_session=staff', 'x-marketbot-intent': 'account-policy' } });
    assert.equal(response.statusCode, 200, response.body);
  };
  const rule = { operation:'withdrawal', asset:'IRT', enabled:true, per_transaction:null, daily:'1000', monthly:null, fee_bps:null };
  await put('/account-policy', { ...rule, scope:'kyc', tier:'0' });
  await put('/fee-groups/vip', { maker_fee_bps: 1, taker_fee_bps: 2 });
  await put('/users/' + user.id + '/fee-group', { fee_group_code:'vip' });
  await put('/account-policy', { ...rule, scope:'vip', tier:'vip', daily:'2000', fee_bps:100 });
  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES ($1,'IRT',5000)", [user.id]);
  const withdraw = () => pg.query(
    `INSERT INTO public.miniapp_withdrawals(id,exchange_user_id,asset,amount,destination)
     VALUES(gen_random_uuid(),$1,'IRT',600,'bank') RETURNING id,platform_fee`, [user.id]);
  const { rows: [withdrawal] } = await withdraw();
  assert.equal(Number(withdrawal.platform_fee), 6);
  await assert.rejects(withdraw(), { code:'P2601' });
  const response = await app.inject({ url:'/v1/account-policy', headers:{ authorization:'Bearer test' } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().rules.find(r => r.asset==='IRT' && r.operation==='withdrawal').daily_remaining, '400');
  await pg.query("UPDATE public.miniapp_withdrawals SET status='cancelled' WHERE id=$1", [withdrawal.id]);
  assert.equal(Number((await pg.query('SELECT available FROM exchange.wallets')).rows[0].available),5000);
  await put('/account-policy', { ...rule, scope:'kyc', tier:'0', enabled:false });
  await assert.rejects(withdraw(), { code:'P2601' });

  const deposits = { ...rule, operation:'deposit', scope:'vip', tier:'standard', fee_bps:125,
    daily:null, monthly:'20000', per_transaction:'15000' };
  await put('/account-policy', deposits);
  const payment = (amount, key) => pg.query(
    `INSERT INTO public.marketbot_payments(id,user_id,provider,amount,request_key,return_url)
     VALUES(gen_random_uuid(),$1,'test',$2,$3,'https://example.test')
     ON CONFLICT(user_id,request_key) DO NOTHING RETURNING platform_fee`, [user.id, amount, key]);
  await assert.rejects(payment('16000','too-large'), { code:'P2601' });
  assert.equal((await payment('12000','first')).rows[0].platform_fee, '150');
  assert.equal((await payment('12000','first')).rows.length, 0);
  await assert.rejects(payment('10000','second'), { code:'P2601' });
  await pg.query("UPDATE public.marketbot_payments SET status='failed' WHERE request_key='first'");
  assert.equal((await payment('10000','second')).rows[0].platform_fee, '125');

  await put('/account-policy', { ...rule, scope:'kyc', tier:'0', asset:'*', operation:'credit', daily:null, enabled:false });
  const denied = await app.inject({
    method:'POST', url:'/v1/secured-credit/requests', headers:{authorization:'Bearer test'},
    payload:{credit_asset:'IRT',requested_credit:'10000',collateral_asset:'USDT',proposed_collateral:'2'},
  });
  assert.equal(denied.statusCode, 403, denied.body);
  await put('/account-policy', { ...rule, scope:'kyc', tier:'0', asset:'*', operation:'trade', daily:null, enabled:false });
  const order = await app.inject({ method:'POST', url:'/v1/orders', headers:{authorization:'Bearer test'}, payload:{} });
  assert.equal(order.statusCode, 403, order.body);
});
