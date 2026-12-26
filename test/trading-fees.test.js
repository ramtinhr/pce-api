import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import feeGroupRoutes from '../src/backoffice/http/routes/fee-groups.js';
import referralRoutes from '../src/backoffice/http/routes/referrals.js';
import { exchangeDb } from './pglite.js';

test('backoffice referral settings apply consistently to VIP spot and auction fills', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const app = Fastify();
  t.after(() => app.close());
  app.decorate('pg', pg);
  await app.register(feeGroupRoutes);
  await app.register(referralRoutes);
  const call = (method, url, payload) => app.inject({ method, url, payload });
  const { rows: [owner] } = await pg.query(
    "INSERT INTO exchange.users(username, display_name) VALUES ('owner', 'Owner') RETURNING id",
  );

  await call("PUT", "/fee-groups/standard", { maker_fee_bps: 0, taker_fee_bps: 0 });
  const input = { owner_id: owner.id, signup_goal: 5, fee_discount_bps: 2500 };
  assert.equal((await call('POST', '/referrals', { ...input, fee_discount_bps: 1.5 })).statusCode, 400);
  const created = await call('POST', '/referrals', input);
  assert.equal(created.statusCode, 201, created.body);
  const { referral } = created.json();
  assert.equal(referral.fee_discount_bps, 2500);
  const { rows: [buyer] } = await pg.query(
    `INSERT INTO exchange.users(username, display_name, referred_by_code_id, signup_completed_at, phone, national_id, first_name, last_name)
     VALUES ('buyer', 'Buyer', $1, now(), '09123456789', '1234567890', 'Test', 'Buyer') RETURNING id`,
    [referral.id],
  );
  const vip = await call('PUT', '/fee-groups/vip1', { maker_fee_bps: 20, taker_fee_bps: 50 });
  assert.equal(vip.statusCode, 200, vip.body);
  const assigned = await call('PUT', `/users/${buyer.id}/fee-group`, { fee_group_code: 'vip1' });
  assert.equal(assigned.statusCode, 200, assigned.body);

  async function fill(table, takerSide, commit = true) {
    const id = randomUUID();
    await pg.query('BEGIN');
    // The engine inserts fills before it credits proceeds. The deferred charge
    // must find the proceeds of the same transaction, including new wallets.
    const auction = table === 'public.miniapp_auction_trades';
    const orderColumns = auction ? ', buy_order_id, sell_order_id' : '';
    const orderValues = auction ? ', gen_random_uuid(), gen_random_uuid()' : '';
    await pg.query(
      `INSERT INTO ${table} (id, symbol, price, quantity, taker_side, buy_user_id, sell_user_id, executed_at${orderColumns})
       VALUES ($1,'USDT_IRT',100,10,$2,$3,$4,now()${orderValues})`,
      [id, takerSide, buyer.id, owner.id],
    );
    await pg.query(
      `INSERT INTO exchange.wallets (user_id, asset, available) VALUES ($1,'USDT',10), ($2,'IRT',1000)
       ON CONFLICT (user_id, asset) DO UPDATE SET available=exchange.wallets.available+EXCLUDED.available`,
      [buyer.id, owner.id],
    );
    await pg.query(commit ? 'COMMIT' : 'ROLLBACK');
    return pg.query(
      'SELECT user_id, asset, amount, available_after, reference_type FROM exchange.wallet_entries WHERE reference_id=$1',
      [id],
    );
  }

  const spot = await fill('exchange.trades', 'buy');
  assert.deepEqual(spot.rows, [{
    user_id: buyer.id, asset: 'USDT', amount: '0.037500000000000000',
    available_after: '9.962500000000000000', reference_type: 'trade_fee',
  }]);
  assert.equal((await call('PATCH', `/referrals/${referral.id}`, { fee_discount_bps: null })).statusCode, 400);
  const updated = await call('PATCH', `/referrals/${referral.id}`, { fee_discount_bps: 5000 });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().referral.completed_signups, 1);
  const listed = await call('GET', `/referrals?owner_id=${owner.id}`);
  assert.equal(listed.json().referrals.find(({ id }) => id === referral.id).fee_discount_bps, 5000);

  const auction = await fill('public.miniapp_auction_trades', 'sell');
  assert.deepEqual(auction.rows, [{
    user_id: buyer.id, asset: 'USDT', amount: '0.010000000000000000',
    available_after: '19.952500000000000000', reference_type: 'auction_trade_fee',
  }]);
  assert.equal((await fill('exchange.trades', 'buy', false)).rows.length, 0);
});
