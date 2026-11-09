import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';
const prefix = '/backoffice/v1/operations';
const user = '00000000-0000-4000-8000-000000000001';

test('operations require a session, and do not expose trading controls', async t => {
  const app = await buildApp({ pg: {}, redis: {}, logger: false, auth: { authenticate: async () => null } });
  t.after(() => app.close());
  for (const path of ['/users', '/withdrawals', '/records/ledger', '/p2p/payments', '/crypto/withdrawals']) {
    assert.equal((await app.inject(prefix + path)).statusCode, 401, path);
  }
  assert.equal((await app.inject(prefix + '/providers')).statusCode, 404);
  assert.equal((await app.inject(prefix + '/exchange/markets')).statusCode, 404);
});

test('operations record queries bind filters, paginate and preserve decimals', async t => {
  const queries = [];
  const pg = { async query(sql, values) {
    queries.push({ sql, values });
    if (sql.includes('to_regclass')) return { rows: [{ present: 'exchange.wallet_entries' }] };
    return { rows: [{ id: '2', amount: '123456789012345678.12345678' }, { id: '1' }] };
  } };
  const app = await buildApp({ pg, redis: {}, auth: ALLOW_ALL, logger: false });
  t.after(() => app.close());
  const response = await app.inject(`${prefix}/records/ledger?user_id=${user}&status=credit&asset=usdt&limit=1&offset=5`);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), { records: [{ id: '2', amount: '123456789012345678.12345678' }], next_offset: 6 });
  assert.deepEqual(queries.at(-1).values, [user, 'credit', 'USDT', 2, 5]);
  assert.match(queries.at(-1).sql, /user_id=\$1 AND kind=\$2 AND asset=\$3/);
  assert.doesNotMatch(queries.at(-1).sql, /SELECT \*/);
});

test('invalid queries never reach the database; missing optional modules return 503', async t => {
  let calls = 0;
  const app = await buildApp({ pg: { async query() { calls++; return { rows: [{ present: null }] }; } }, redis: {}, auth: ALLOW_ALL, logger: false });
  t.after(() => app.close());
  for (const query of ['limit=0', 'limit=101', 'offset=-1', 'user_id=invalid']) {
    const response = await app.inject(`${prefix}/records/ledger?${query}`);
    assert.equal(response.statusCode, 400, query);
  }
  assert.equal(calls, 0);
  assert.equal((await app.inject(prefix + '/records/secret')).statusCode, 404);
  assert.equal((await app.inject(prefix + '/records/auctions')).statusCode, 503);
});

test('operations login cookie covers the new namespace and session restores', async t => {
  const auth = { ttlSeconds: 60, login: async () => ({ token: 'test-token', admin: { id: 1, username: 'operator' } }), authenticate: async token => token === 'test-token' ? { id: 1, username: 'operator' } : null };
  const app = await buildApp({ pg: {}, redis: {}, auth, logger: false });
  t.after(() => app.close());
  const login = await app.inject({ method: 'POST', url: prefix + '/auth/login', payload: { username: 'operator', password: 'example' } });
  assert.equal(login.statusCode, 200);
  assert.match(login.headers['set-cookie'], /Path=\/backoffice\/v1/);
  const cookie = login.headers['set-cookie'].split(';')[0];
  assert.equal((await app.inject({ url: prefix + '/auth/me', headers: { cookie } })).statusCode, 200);
});

test('record projections execute against the migrated Postgres schema', async t => {
  const { exchangeDb } = await import('./pglite.js');
  const pg = await exchangeDb();
  const app = await buildApp({ pg, redis: {}, auth: ALLOW_ALL, logger: false });
  t.after(async () => { await app.close(); await pg.end(); });
  const created = await app.inject({ method: 'POST', url: prefix + '/users', payload: { username: 'ops_test', display_name: 'Operations Test' } });
  assert.equal(created.statusCode, 201);
  const id = created.json().user.id;
  for (const resource of ['bank-accounts', 'deposits', 'payments', 'ledger']) {
    const response = await app.inject(`${prefix}/records/${resource}?user_id=${id}`);
    assert.equal(response.statusCode, 200, `${resource}: ${response.body}`);
    assert.deepEqual(response.json(), { records: [], next_offset: null });
  }
});
