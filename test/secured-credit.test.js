import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { exchangeDb } from './pglite.js';

test('secured-credit intake is owner-scoped and does not change wallets', async (t) => {
  const pg = await exchangeDb();
  const { rows: [owner, other] } = await pg.query(
    "INSERT INTO exchange.users(kyc_level,username,display_name) VALUES(2,'owner','Owner'),(2,'other','Other') RETURNING id",
  );
  const app = await buildApp({
    pg, redis: {}, logger: false,
    customerAuth: { authenticate: async (token) => ({ owner, other })[token] ?? null },
    auth: { authenticate: async (token) => token === 'staff' ? { role: 'admin', username: 'staff' } : null },
  });
  t.after(async () => { await app.close(); await pg.end(); });
  const url = '/v1/secured-credit/requests';
  const ownerHeaders = { authorization: 'Bearer owner' };
  const payload = {
    credit_asset: 'IRT', requested_credit: '500000',
    collateral_asset: 'USDT', proposed_collateral: '10.25',
  };
  assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: ownerHeaders, payload: {} })).statusCode, 400);
  const created = await app.inject({ method: 'POST', url, headers: ownerHeaders, payload });
  assert.equal(created.statusCode, 201, created.body);
  const { request } = created.json();
  assert.equal(request.status, 'pending');
  assert.equal(request.proposed_collateral, '10.25');
  assert.equal((await app.inject({ method: 'POST', url, headers: ownerHeaders, payload })).statusCode, 409);
  const cancel = `${url}/${request.id}/cancel`;
  assert.equal((await app.inject({ method: 'POST', url: cancel, headers: { authorization: 'Bearer other' } })).statusCode, 404);
  const queue = await app.inject({ url: '/backoffice/v1/secured-credit/requests', headers: { cookie: 'mb_backoffice_session=staff' } });
  assert.equal(queue.statusCode, 200);
  assert.equal(queue.json().requests[0].id, request.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const cancelled = await app.inject({ method: 'POST', url: cancel, headers: ownerHeaders });
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().request.status, 'cancelled');
  }
  assert.equal((await pg.query('SELECT count(*)::int AS total FROM exchange.wallet_entries')).rows[0].total, 0);
});

test('both wallets are available and approval and closure move collateral atomically', async (t) => {
  const pg = await exchangeDb();
  const { rows: [user] } = await pg.query(
    "INSERT INTO exchange.users(kyc_level,username,display_name) VALUES(2,'borrower','Borrower') RETURNING id",
  );
  const app = await buildApp({
    pg, redis: {}, logger: false,
    customerAuth: { authenticate: async (token) => token === 'borrower' ? user : null },
    auth: { authenticate: async (token) => token === 'staff' ? { role: 'admin', username: 'staff' } : null },
  });
  t.after(async () => { await app.close(); await pg.end(); });
  const customer = { authorization: 'Bearer borrower' };
  const admin = { cookie: 'mb_backoffice_session=staff', 'x-marketbot-intent': 'secured-credit' };
  const wallets = () => app.inject({ url: '/v1/secured-credit/wallets', headers: customer });
  assert.deepEqual((await wallets()).json(), { request_id: null, collateral: [], credit: [] });
  const requestUrl = '/v1/secured-credit/requests';
  const payload = {
    credit_asset: 'IRT', requested_credit: '500000',
    collateral_asset: 'USDT', proposed_collateral: '10.25',
  };
  const submit = () => app.inject({ method: 'POST', url: requestUrl, headers: customer, payload });
  const created = await submit();
  assert.equal(created.statusCode, 201, created.body);
  const { id } = created.json().request;
  const adminWallets = () => app.inject({ url: `/backoffice/v1/users/${user.id}/wallets`, headers: admin });
  const queued = await adminWallets();
  assert.equal(queued.statusCode, 200, queued.body);
  assert.equal(queued.json().secured_credit.request.id, id);
  assert.equal(queued.json().secured_credit.request.status, 'pending');
  assert.equal((await app.inject({
    method: 'POST', url: '/backoffice' + requestUrl + '/' + id + '/approve',
    headers: { ...admin, 'x-marketbot-intent': 'wallet-operation' },
  })).statusCode, 403);
  const mutate = (action) => app.inject({
    method: 'POST', url: '/backoffice' + requestUrl + '/' + id + '/' + action, headers: admin,
  });
  const refused = await mutate('approve');
  assert.equal(refused.statusCode, 409, refused.body);
  assert.deepEqual((await wallets()).json(), { request_id: null, collateral: [], credit: [] });

  await pg.query("INSERT INTO exchange.wallets(user_id,asset,available) VALUES ($1,'USDT',11)", [user.id]);
  for (let retry = 0; retry < 2; retry++) {
    const approved = await mutate('approve');
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().request.status, 'approved');
  }
  assert.deepEqual((await wallets()).json(), {
    request_id: id,
    collateral: [{ asset: 'USDT', locked: '10.25' }],
    credit: [{ asset: 'IRT', approved_limit: '500000' }],
  });
  const customerWallets = await app.inject({ url: '/v1/wallet', headers: customer });
  assert.equal(customerWallets.statusCode, 200, customerWallets.body);
  assert.deepEqual(customerWallets.json().secured_credit, (await wallets()).json());
  const backofficeWallets = (await adminWallets()).json();
  assert.equal(backofficeWallets.wallets[0].available, '0.75');
  assert.equal(backofficeWallets.secured_credit.request.status, 'approved');
  assert.deepEqual(backofficeWallets.secured_credit.collateral, customerWallets.json().secured_credit.collateral);
  assert.deepEqual(backofficeWallets.secured_credit.credit, customerWallets.json().secured_credit.credit);
  const cancel = await app.inject({ method: 'POST', url: requestUrl + '/' + id + '/cancel', headers: customer });
  assert.equal(cancel.statusCode, 409);
  await assert.rejects(pg.query("UPDATE exchange.wallets SET frozen=0 WHERE user_id=$1", [user.id]),
    { constraint: 'marketbot_reservation_coverage' });
  assert.equal((await submit()).statusCode, 409);
  for (let retry = 0; retry < 2; retry++) {
    const closed = await mutate('close');
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().request.status, 'closed');
  }
  assert.deepEqual((await wallets()).json(), { request_id: null, collateral: [], credit: [] });
  const { rows } = await pg.query(
    'SELECT kind, trim_scale(available_after)::text AS available FROM exchange.wallet_entries ORDER BY id',
  );
  assert.deepEqual(rows, [{ kind: 'freeze', available: '0.75' }, { kind: 'unfreeze', available: '11' }]);
  assert.equal((await submit()).statusCode, 201);
});
