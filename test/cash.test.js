import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Cash, allocate } from '../src/shared/services/cash.js';
import { PickupOtp } from '../src/customers/http/routes/cash.js';

const location = { latitude: 0, longitude: 0 };
test('nearest sufficient warehouse wins, otherwise show the nearest site shortfall', () => {
  const sites = [3, 1, 2].map((n) => ({ ...location, id: String(n), longitude: n, available: n * 100 }));
  const plan = (amount) => allocate({ ...location, amount }, sites);
  assert.equal(plan(150).site_id, '2');
  assert.equal(plan(150).shortfall, 0);
  assert.equal(plan(350).site_id, '1');
  assert.equal(plan(350).shortfall, 250);
  assert.equal(allocate({ ...location, amount: 1 }, []), null);
});

test('cash reservations, dual confirmation and single-use handoff', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    query: db.query.bind(db),
    connect: async () => ({ query: db.query.bind(db), release() {} }),
  };
  const buyer = crypto.randomUUID(),
    receiver = crypto.randomUUID();
  await db.exec(`CREATE SCHEMA exchange;
 CREATE TABLE exchange.users(id uuid PRIMARY KEY,phone text,national_id text,kyc_level int,status text,is_demo boolean,first_name text,last_name text);
 INSERT INTO exchange.users VALUES ('${buyer}','+989121234567','123',1,'active',false),('${receiver}','+989121234568','456',1,'active',false);
 CREATE TABLE marketbot_withdrawal_challenges(id uuid,phone text,ip text,code_hash text,intent_hash text,created_at timestamptz DEFAULT now(),expires_at timestamptz,consumed_at timestamptz, attempts int DEFAULT 0);`);
  for (const name of ['028_authenticator', '030_cash', '031_cash_transfers'])
    await db.exec(readFileSync(new URL('../migrations/' + name + '.sql', import.meta.url), 'utf8'));
  const cash = new Cash(pool);
  let code;
  const otp = new PickupOtp(pool, {
    secret: 's'.repeat(32),
    resendSeconds: 0,
    sms: {
      configured: true,
      sendCode: async (_, c) => {
        code = c;
      },
    },
  });
  const site = await cash.site({ ...location, address: 'A' });
  const seed = (siteId, amount) =>
    pool.query('UPDATE cash_sites SET available=available+$2 WHERE id=$1', [siteId, amount]);
  await seed(site.id, 100);
  const order = await cash.request(buyer, { ...location, amount: 90, receiver_id: receiver });
  const approval = {
    action: 'approve',
    site_id: site.id,
    identity_checked: true,
    payment_checked: true,
    payment_reference: 'paid',
  };
  assert.equal((await cash.autoApproveVerified(order.id, approval)).status, 'pending');
  await assert.rejects(cash.decide(order.id, { ...approval, site_id: undefined }, 'a'));
  await cash.decide(order.id, approval, 'a');
  assert.equal((await cash.queue()).sites[0].available, 10);
  const other = await cash.request(buyer, { ...location, amount: 20 });
  await assert.rejects(cash.decide(other.id, approval, 'a'), /insufficient/);
  const [{ id }] = (await cash.list(receiver)).orders[0].pickups;
  const handoff = { site_id: site.id, identity_checked: true, national_id: '456' };
  for (const user of [buyer, receiver]) {
    await assert.rejects(cash.release(id, handoff, 'b'), /fresh/);
    await cash.challenge(id, user, '127.0.0.1', otp);
    await assert.rejects(cash.confirm(id, user, { code: code === '000000' ? '111111' : '000000' }, otp));
    await cash.confirm(id, user, { code }, otp);
    await assert.rejects(cash.confirm(id, user, { code }, otp));
  }
  await assert.rejects(cash.release(id, handoff, 'a'), /second/);
  await assert.rejects(cash.release(id, { ...handoff, national_id: '123' }, 'b'), /identity/);
  await cash.release(id, handoff, 'b');
  await assert.rejects(cash.release(id, handoff, 'b'), /unavailable/);
  assert.equal((await cash.list(receiver)).orders[0].status, 'completed');

  const source = await cash.site({ ...location, longitude: 2, address: 'B' });
  await seed(source.id, 15);
  const transfer = { from_site_id: source.id, to_site_id: site.id, amount: 5, reference: 'move' };
  const automated = new Cash(pool, { autoApprovalEnabled: true });
  const checks = { ...approval, payment_reference: 'second' };
  assert.equal((await automated.autoApproveVerified(other.id, checks)).status, 'pending');
  await assert.rejects(cash.decide(other.id, checks, 'a'), /insufficient/);
  await assert.rejects(cash.transfer({ ...transfer, amount: 16 }, 'a'), /insufficient/);
  await cash.transfer(transfer, 'a');
  await assert.rejects(cash.transfer(transfer, 'a'), /duplicate/);
  await cash.transfer({ ...transfer, reference: 'move2' }, 'a');
  const balances = (await cash.queue()).sites;
  assert.equal(balances.find((s) => s.id === source.id).available, 5);
  assert.equal(balances.find((s) => s.id === site.id).available, 20);
  await cash.decide(other.id, { ...approval, payment_reference: 'second' }, 'a');
  const assigned = (await cash.list(buyer)).orders.find((o) => o.id === other.id);
  assert.deepEqual(
    assigned.pickups.map((p) => p.site_id),
    [site.id],
  );
  await cash.decide(other.id, { action: 'cancel' }, 'a');
  assert.equal((await cash.queue()).sites.find((s) => s.id === site.id).available, 20);
  const self = await cash.request(buyer, { ...location, amount: 10 });
  await cash.decide(self.id, { ...approval, payment_reference: 'third' }, 'a');
  const pickup = (await cash.list(buyer)).orders.find((o) => o.id === self.id).pickups[0];
  await assert.rejects(cash.challenge(pickup.id, receiver, '127.0.0.1', otp), /unavailable/);
  await cash.challenge(pickup.id, buyer, '127.0.0.1', otp);
  await cash.confirm(pickup.id, buyer, { code }, otp);
  await cash.release(pickup.id, { ...handoff, national_id: '123' }, 'b');
  await seed(site.id, 3000);
  const boundary = await cash.request(buyer, { ...location, amount: 2000 });
  const small = await cash.request(buyer, { ...location, amount: 1999 });
  const verified = { ...approval, payment_reference: 'verified' };
  assert.equal((await automated.autoApproveVerified(boundary.id, verified)).status, 'pending');
  assert.equal((await automated.autoApproveVerified(small.id, verified)).status, 'approved');
});

test('cash endpoints enforce customer sessions, admin sessions and cash intent', async (t) => {
  const { buildApp } = await import('../src/app.js');
  const { ALLOW_ALL } = await import('./allowAll.js');
  let signedIn = false;
  const auth = { ...ALLOW_ALL, authenticate: async () => (signedIn ? { role: 'admin', username: 'operator' } : null) };
  const pg = { query: async () => ({ rows: [] }) };
  const app = await buildApp({ pg, redis: {}, logger: false, auth, docs: false });
  t.after(() => app.close());
  assert.equal((await app.inject('/v1/cash/orders')).statusCode, 401);
  assert.equal((await app.inject('/backoffice/v1/cash/orders')).statusCode, 401);
  signedIn = true;
  assert.equal((await app.inject('/backoffice/v1/cash/orders')).statusCode, 200);
  const wrongIntent = await app.inject({
    method: 'POST',
    url: '/backoffice/v1/cash/sites',
    headers: { 'x-marketbot-intent': 'unrelated' },
  });
  assert.equal(wrongIntent.statusCode, 403);
});
