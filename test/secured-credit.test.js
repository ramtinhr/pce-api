import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { exchangeDb } from './pglite.js';

test('secured-credit intake is owner-scoped and does not change wallets', async (t) => {
  const pg = await exchangeDb();
  const { rows: [owner, other] } = await pg.query(
    "INSERT INTO exchange.users(username,display_name) VALUES('owner','Owner'),('other','Other') RETURNING id",
  );
  const app = await buildApp({
    pg, redis: {}, logger: false,
    customerAuth: { authenticate: async (token) => ({ owner, other })[token] ?? null },
    auth: { authenticate: async (token) => token === 'staff' ? { username: 'staff' } : null },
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
