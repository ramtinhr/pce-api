import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { exchangeDb } from './pglite.js';
import { buildApp } from '../src/app.js';
import { AuthStore } from '../src/backoffice/services/auth.js';
import { Cash } from '../src/shared/services/cash.js';

test('warehouse roles restrict sites, require independent approval and preserve immutable receipts', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const cash = new Cash(pg);
  const sites = await Promise.all(
    ['A', 'B'].map((address) => cash.site({ address, latitude: 35, longitude: 51 })),
  );
  const [a, b] = sites.map((s) => s.id);
  await pg.query(
    'CREATE ROLE marketbot_api_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  );
  await pg.query(readFileSync(new URL('../migrations/runtime-grants.sql', import.meta.url), 'utf8'));
  await pg.query('SET SESSION AUTHORIZATION marketbot_api_runtime');
  const password = 'sample-test-password';
  const auth = new AuthStore(pg);
  const root = await auth.createAdmin('root', password, null);
  const app = await buildApp({ pg, auth, redis: {}, logger: false, docs: false });
  t.after(() => app.close());
  const login = async (name) => (await auth.login(name, password)).token;
  const admin = await login('root');
  const call = (token, url, payload) =>
    app.inject({
      method: payload ? 'POST' : 'GET',
      url: '/backoffice/v1/' + url,
      headers: { cookie: 'mb_backoffice_session=' + token, 'x-marketbot-intent': 'cash' },
      payload,
    });
  async function add(name, role, site) {
    const res = await call(admin, 'admins', { username: name, password, role, site_ids: [site] });
    assert.equal(res.statusCode, 201, res.body);
    return login(name);
  }
  const keeper = await add('keeper', 'warehouse_keeper', a);
  const manager = await add('manager', 'warehouse_admin', a);
  const other = await add('other', 'warehouse_admin', b);
  const me = (await call(keeper, 'auth/me')).json().admin;
  assert.equal(me.role, 'warehouse_keeper');
  assert.deepEqual(me.site_ids, [a]);
  for (const path of ['admins', 'cash/orders', 'cash/sales', 'cash/sites', 'users'])
    assert.equal((await call(keeper, path)).statusCode, 403, path);
  assert.equal((await call(manager, 'cash/transfers', {})).statusCode, 403);
  assert.equal(
    (await call(admin, 'admins/' + root.id + '/access', { role: 'warehouse_keeper', site_ids: [a] }))
      .statusCode,
    403,
  );
  for (const token of [keeper,manager]){
    assert.equal((await call(token,'jobs')).statusCode,403);
    assert.equal((await call(token,'jobs/'+crypto.randomUUID()+'/retry',{})).statusCode,403);
    assert.equal((await call(token,'cash/orders/'+crypto.randomUUID()+'/card')).statusCode,403);
  }
  assert.equal((await call(admin,'jobs')).statusCode,200);
  assert.equal((await call(admin,'jobs/'+crypto.randomUUID()+'/retry',{})).statusCode,403);
  const path = 'cash/receipts';
  const document = (
    await sharp({ create: { width: 300, height: 300, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
  ).toString('base64');
  const body = { site_id: a, reference: 'delivery-1', amount: 120, document, cash_checked: true };
  assert.equal((await call(keeper, path, { ...body, site_id: b })).statusCode, 403);
  assert.equal((await call(keeper, path, { ...body, document: 'bad' })).statusCode, 400);
  for (const actor of [admin, manager]) assert.equal((await call(actor, path, body)).statusCode, 403);
  const res = await call(keeper, path, body);
  assert.equal(res.statusCode, 200, res.body);
  const receipt = res.json();
  assert.equal(receipt.status, 'pending');
  assert.equal((await call(keeper, path, body)).statusCode, 409);
  const list = await call(manager, path + '?search=WH-' + receipt.serial);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().receipts.length, 1);
  assert.equal(list.json().sites[0].available, 0);
  assert.equal(list.json().sites.length, 1);
  assert.equal((await call(other, path)).json().receipts.length, 0);
  const url = path + '/' + receipt.id;
  assert.equal((await call(other, url + '/document')).statusCode, 404);
  assert.equal((await call(manager, url + '/document')).headers['content-type'], 'image/jpeg');
  const decision = url + '/decision',
    approval = { action: 'approve', document_checked: true };
  assert.equal((await call(keeper, decision, approval)).statusCode, 403);
  assert.equal((await call(other, decision, approval)).statusCode, 404);
  assert.equal((await call(manager, decision, { action: 'approve' })).statusCode, 400);
  const change = await call(admin, 'admins/' + me.id + '/access', { role: 'warehouse_admin', site_ids: [a] });
  assert.equal(change.statusCode, 200, change.body);
  assert.equal((await call(keeper, path)).statusCode, 401);
  const promoted = await login('keeper');
  assert.equal((await call(promoted, decision, approval)).statusCode, 403);
  const posted = await call(manager, decision, approval);
  assert.equal(posted.statusCode, 200, posted.body);
  assert.equal((await call(manager, decision, approval)).json().replayed, true);
  assert.equal((await call(manager, path)).json().sites[0].available, 120);
  await assert.rejects(pg.query("UPDATE cash_intakes SET status='rejected',reason='x'"));
  await assert.rejects(pg.query('DELETE FROM cash_receipts'));
  const next = await add('second', 'warehouse_keeper', a);
  const second = await call(next, path, { ...body, reference: 'delivery-2' });
  assert.equal(
    (
      await call(manager, path + '/' + second.json().id + '/decision', {
        action: 'reject',
        reason: 'count mismatch',
      })
    ).json().status,
    'rejected',
  );
  assert.equal((await call(manager, path)).json().sites[0].available, 120);

  // Independent scopes: keep at A, approve at B. Admin membership never
  // grants keeper access elsewhere, and cannot bypass maker/checker rules.
  const mixed = {
    roles: ['warehouse_keeper', 'warehouse_admin'],
    keeper_site_ids: [a],
    manager_site_ids: [b],
  };
  const multi = await call(admin, 'admins', { username: 'combined', password, ...mixed });
  assert.equal(multi.statusCode, 201, multi.body);
  const target = multi.json().admin.id;
  const combined = await login('combined');
  assert.deepEqual((await call(combined, 'auth/me')).json().admin.roles, mixed.roles);
  assert.equal((await call(combined, 'admins')).statusCode, 403);
  assert.equal((await call(combined, path)).json().sites.length, 2);
  assert.equal((await call(combined, path, { ...body, site_id: b, reference: 'forbidden' })).statusCode, 403);
  const own = (await call(combined, path, { ...body, reference: 'combined-A' })).json();
  assert.ok(own.serial);
  const another = (await call(next, path, { ...body, reference: 'another-A' })).json();
  assert.equal((await call(combined, path + '/' + another.id + '/decision', approval)).statusCode, 403);
  const keeperB = await add('keeper-b', 'warehouse_keeper', b);
  const atB = (await call(keeperB, path, { ...body, site_id: b, reference: 'delivery-B' })).json();
  assert.equal((await call(combined, path + '/' + atB.id + '/decision', approval)).statusCode, 200);

  const update = 'admins/' + target + '/access';
  for (const invalid of [
    { roles: [] },
    { roles: ['unknown'] },
    { roles: ['admin', 'admin'] },
    { roles: ['warehouse_keeper'] },
    { roles: ['admin'], keeper_site_ids: [a] },
    { ...mixed, manager_site_ids: [crypto.randomUUID()] },
    { ...mixed, keeper_site_ids: [a, a] },
  ])
    assert.equal((await call(admin, update, invalid)).statusCode, 400);
  assert.equal((await call(admin, update, { ...mixed, roles: [...mixed.roles, 'admin'] })).statusCode, 200);
  assert.equal((await call(combined, path)).statusCode, 401);
  const all = await login('combined');
  assert.equal((await call(all, 'admins')).statusCode, 200);
  assert.equal((await call(all, path + '/' + own.id + '/decision', approval)).statusCode, 403);
  assert.equal((await call(all, path, { ...body, site_id: b, reference: 'forbidden' })).statusCode, 403);
  assert.equal((await call(all, path, { ...body, reference: 'admin-keeper' })).statusCode, 200);
  assert.equal((await call(all, path + '/' + another.id + '/decision', approval)).statusCode, 200);
  const self = 'admins/' + root.id + '/access';
  const selfGrants = { ...mixed, roles: ['admin', ...mixed.roles] };
  assert.equal((await call(keeperB, self, selfGrants)).statusCode, 403);
  assert.equal((await call(admin, self, selfGrants)).statusCode, 200);
  assert.equal((await call(admin, 'auth/me')).statusCode, 401);
  const updated = await login('root');
  assert.equal((await call(updated, 'admins')).statusCode, 200);
  assert.equal((await call(updated, self, mixed)).statusCode, 403);
  const issued = await call(updated, path, { ...body, reference: 'self-assigned' });
  assert.equal(issued.statusCode, 200);
  const selfDecision = path + '/' + issued.json().id + '/decision';
  assert.equal((await call(updated, selfDecision, approval)).statusCode, 403);
  assert.equal((await call(all, selfDecision, approval)).statusCode, 200);
  assert.equal((await call(updated, self, { roles: ['admin'] })).statusCode, 200);
  assert.equal((await call(await login('root'), path, body)).statusCode, 403);
});

test('migration 034 preserves single-role accounts and warehouse assignments', async (t) => {
  const pg = await exchangeDb({ migrate: false });
  t.after(() => pg.end());
  const site = '11111111-1111-4111-8111-111111111111';
  await pg.query(`CREATE TABLE dashboard_admins (
    role text, site_ids uuid[], CONSTRAINT warehouse_scope CHECK (role IS NOT NULL)
  );
  INSERT INTO dashboard_admins VALUES
    ('admin', '{}'), ('warehouse_keeper', '{${site}}'), ('warehouse_admin', '{${site}}');`);
  await pg.query(readFileSync(new URL('../migrations/034_multiple_roles.sql', import.meta.url), 'utf8'));
  const { rows } = await pg.query('SELECT * FROM dashboard_admins ORDER BY roles[1]');
  assert.deepEqual(rows, [
    { roles: ['admin'], keeper_site_ids: [], manager_site_ids: [] },
    { roles: ['warehouse_admin'], keeper_site_ids: [], manager_site_ids: [site] },
    { roles: ['warehouse_keeper'], keeper_site_ids: [site], manager_site_ids: [] },
  ]);
});
