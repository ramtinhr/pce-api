import sharp from 'sharp';
import { WarehouseReceipts } from '../src/backoffice/services/receipts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { exchangeDb } from './pglite.js';
import { WalletService } from '../src/shared/services/wallets.js';
import { Cash } from '../src/shared/services/cash.js';
import { CashSales } from '../src/shared/services/cashSales.js';
import { SaleOtp } from '../src/customers/http/routes/cash.js';

test('physical sales bind customer consent to one quote and credit exactly once', async (t) => {
  const db = await exchangeDb();
  t.after(() => db.end());
  const user = crypto.randomUUID();
  await db.query(
    `INSERT INTO exchange.users(id,username,display_name,phone,national_id,kyc_level,is_demo)
 VALUES($1,'seller','Seller','+989121234567','1234567890',2,false)`,
    [user],
  );
  const cash = new Cash(db);
  const sales = new CashSales(db, new WalletService(db));
  const location = { latitude: 35, longitude: 51 };
  const site = await cash.site({ ...location, address: 'A' });
  const book = new WarehouseReceipts(db, sales);
  const {
    rows: [keeper, manager, first],
  } = await db.query(
    `INSERT INTO dashboard_admins(username,password_hash,roles,keeper_site_ids,manager_site_ids)
    VALUES('keeper','x','{warehouse_keeper}',ARRAY[$1::uuid],'{}'),('second','x','{warehouse_admin}','{}',ARRAY[$1::uuid]),
    ('first','x','{admin}','{}','{}') RETURNING *`,
    [site.id],
  );
  const document = (
    await sharp({ create: { width: 320, height: 320, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
  ).toString('base64');
  const decision = { action: 'approve', document_checked: true };
  let code;
  const otp = new SaleOtp(db, {
    secret: 's'.repeat(32),
    resendSeconds: 0,
    sms: {
      configured: true,
      sendCode: async (_, c) => {
        code = c;
      },
    },
  });
  const count = async () =>
    Number((await db.query('SELECT available FROM public.cash_sites')).rows[0].available);
  await db.query(
    "UPDATE marketbot_account_rules SET fee_bps=25 WHERE scope='vip' AND tier='standard' AND asset='USDT' AND operation='deposit'",
  );
  await db.query(`INSERT INTO marketbot_account_rules(scope,tier,operation,asset,fee_bps,updated_by)
 VALUES('vip','standard','deposit','USDT',25,'test') ON CONFLICT DO NOTHING`);
  for (const [asset, rate, net] of [
    ['USD', '1', '100'],
    ['IRT', '98400', '9840000'],
    ['USDT', '0.9999', '99.740025'],
  ]) {
    const body = { ...location, amount: 100, asset };
    const key = crypto.randomUUID();
    const sale = await sales.request(user, body, key);
    const id = sale.id;
    assert.equal((await sales.request(user, body, key)).id, id);
    await assert.rejects(sales.request(user, { ...body, amount: 101 }, key), /already used/);
    const review = { site_id: site.id, action: 'quote', rate, identity_checked: true };
    if (asset === 'USD') await assert.rejects(sales.review(id, { ...review, rate: '2' }, 'first'), /invalid/);
    const quote = await sales.review(id, review, 'first');
    assert.equal(quote.net, net);
    const receipt = {
      amount: 100,
      site_id: site.id,
      reference: asset,
      sale_id: id,
      document,
      national_id: '1234567890',
      cash_checked: true,
      identity_checked: true,
    };
    const before = await count();
    await assert.rejects(book.submit(keeper, receipt), /verification/);
    assert.equal(await count(), before);
    await assert.rejects(sales.send(id, crypto.randomUUID(), '127.0.0.1', otp), /not found/);
    await sales.send(id, user, '127.0.0.1', otp);
    await assert.rejects(sales.confirm(id, user, { code }, otp), /acceptance/);
    await sales.confirm(id, user, { code, accept_quote: true }, otp);
    await assert.rejects(sales.cancel(user, id), /handover/);
    await assert.rejects(book.submit(keeper, { ...receipt, amount: 1 }), /full count/);
    await assert.rejects(book.submit(keeper, { ...receipt, national_id: 'wrong' }), /identity/);
    if (asset !== 'USD')
      await assert.rejects(book.submit(keeper, { ...receipt, reference: 'USD' }), /duplicate/);
    const intake = await book.submit(keeper, receipt);
    assert.equal(await count(), before);
    await assert.rejects(book.decide(first, intake.id, decision), /another operator/);
    const settle = () => book.decide(manager, intake.id, decision);
    if (asset === 'USDT') {
      const feeUpdate =
        "UPDATE marketbot_account_rules SET fee_bps=$1 WHERE scope='vip' AND tier='standard' AND asset='USDT' AND operation='deposit'";
      await db.query(feeUpdate, [50]);
      await assert.rejects(settle(), /changed fee/);
      assert.equal(await count(), before);
      assert.equal((await db.query("SELECT * FROM exchange.wallets WHERE asset='USDT'")).rows.length, 0);
      await db.query(feeUpdate, [25]);
    }
    if (asset === 'USD') {
      await db.query("INSERT INTO exchange.wallets(user_id,asset,status) VALUES($1,'USD','closed')", [user]);
      await assert.rejects(settle(), /closed/);
      assert.equal(await count(), before);
      assert.equal((await db.query('SELECT * FROM cash_receipts')).rows.length, 0);
      await db.query("UPDATE exchange.wallets SET status='active' WHERE user_id=$1", [user]);
    }
    assert.equal((await settle()).replayed, false);
    assert.equal((await settle()).replayed, true);
    assert.equal(await count(), before + 100);
    assert.equal(
      (
        await db.query('SELECT trim_scale(available)::text balance FROM exchange.wallets WHERE asset=$1', [
          asset,
        ])
      ).rows[0].balance,
      net,
    );
    assert.equal(
      (await db.query('SELECT * FROM exchange.wallet_entries WHERE reference_id=$1', [id])).rows.length,
      1,
    );
  }
  assert.equal((await sales.queue()).sales.length, 3);
  assert.equal((await sales.list(user)).sales[0].status, 'settled');
  const create = () => sales.request(user, { ...location, amount: 50, asset: 'USD' }, crypto.randomUUID());
  const a = await create();
  const b = await create();
  const quote = { site_id: site.id, action: 'quote', rate: '1', identity_checked: true };
  for (const sale of [a, b]) await sales.review(sale.id, quote, 'first');
  await sales.send(a.id, user, '127.0.0.1', otp);
  await assert.rejects(sales.confirm(b.id, user, { code, accept_quote: true }, otp), {
    code: 'otp_intent_mismatch',
  });
  await db.query("UPDATE cash_sales SET expires_at=now()-interval '1 minute' WHERE id=$1", [a.id]);
  await assert.rejects(sales.confirm(a.id, user, { code, accept_quote: true }, otp), /unavailable/);
  await sales.cancel(user, a.id);
  await sales.review(b.id, { action: 'reject' }, 'first');
  await assert.rejects(sales.send(b.id, user, '127.0.0.1', otp), /unavailable/);
  assert.equal(await count(), 300);
  const {
    rows: [usage],
  } = await db.query(
    "SELECT sum(amount)::int AS total FROM marketbot_funding_history WHERE user_id=$1 AND asset='USD' AND operation='deposit'",
    [user],
  );
  assert.equal(usage.total, 100);
});
