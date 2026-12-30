import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';
import { hashPassword, LoginThrottle, passwordProblem, readCookie, usernameProblem, verifyPassword } from '../src/backoffice/services/auth.js';

const quietRedis = {
  async get() { return null; },
  async smembers() { return []; },
  async scan() { return ['0', []]; },
  async mget() { return []; },
  async ping() { return 'PONG'; },
  duplicate() { return { async blpop() { return null; }, disconnect() {} }; },
};
const noPg = { async query() { throw new Error('no database in this test'); } };

/** The AuthStore surface the routes use, with one admin and sessions in a Map. */
function fakeAuth() {
  const sessions = new Map();
  return {
    log: null,
    ttlSeconds: 3600,
    sessions,
    async ready() {},
    async login(username, password) {
      if (username.trim().toLowerCase() !== 'root' || password !== 'correct horse battery') return null;
      const token = `t${sessions.size + 1}`;
      sessions.set(token, { id: 1, role: 'admin', username: 'root', sessionHash: token });
      return { token, admin: { id: 1, username: 'root' } };
    },
    async authenticate(token) { return sessions.get(token) ?? null; },
    async logout(token) { sessions.delete(token); },
    async listAdmins() { return [{ id: 1, username: 'root' }]; },
  };
}

async function app(auth = fakeAuth()) {
  return buildApp({ pg: noPg, redis: quietRedis, auth, logger: false });
}

const login = (a, body, headers = {}) => a.inject({ method: 'POST', url: '/backoffice/v1/auth/login', payload: body, headers });

test('all authenticated backoffice mutations require an intent header before side effects', async t => {
  const auth = fakeAuth();
  let changes = 0;
  auth.createAdmin = async () => { changes++; return { id: 2 }; };
  const a = await app(auth);
  t.after(() => a.close());
  await login(a, { username: 'root', password: 'correct horse battery' });
  const cookie = 'mb_backoffice_session=t1';
  for (const [method, url] of [
    ['POST', '/admins'], ['POST', '/auth/password'], ['POST', '/admins/2/password'],
    ['DELETE', '/admins/2'], ['POST', '/users'], ['PATCH', '/users/some-id'],
    ['POST', '/users/some-id/status'],
  ]) {
    const res = await a.inject({ method, url: '/backoffice/v1'+url, headers: { cookie } });
    assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
  }
  assert.equal(changes, 0);
  const res = await a.inject({ method: 'POST', url: '/backoffice/v1/admins',
    headers: { cookie, 'x-marketbot-intent': 'backoffice-operation' },
    payload: { username: 'operator', role:'admin', password: 'correct horse battery' } });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(changes, 1);
  assert.equal((await a.inject({url:'/backoffice/v1/admins',headers:{cookie}})).statusCode,200);
});

test('passwords hash with a fresh salt and verify only themselves', async () => {
  const a = await hashPassword('correct horse battery');
  const b = await hashPassword('correct horse battery');
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$32768\$8\$1\$/);
  assert.equal(await verifyPassword('correct horse battery', a), true);
  assert.equal(await verifyPassword('correct horse batterx', a), false);
  assert.equal(await verifyPassword('anything', 'not-a-hash'), false);
});

test('usernames and passwords are checked before they are stored', () => {
  assert.equal(usernameProblem('ops.admin'), null);
  assert.ok(usernameProblem('ab'));
  assert.ok(usernameProblem('Has Space'));
  assert.equal(passwordProblem('twelve chars'), null);
  assert.ok(passwordProblem('short'));
});

test('the throttle blocks an address+account after five failures, not the account elsewhere', () => {
  const t = new LoginThrottle();
  const now = 1_000_000;
  for (let i = 0; i < 5; i++) t.fail('1.1.1.1', 'root', now);
  assert.ok(t.retryAfter('1.1.1.1', 'root', now) > 0);
  assert.equal(t.retryAfter('2.2.2.2', 'root', now), 0);
  assert.equal(t.retryAfter('1.1.1.1', 'root', now + 15 * 60_000), 0);
});

test('cookies are read by exact name', () => {
  assert.equal(readCookie('a=1; mb_backoffice_session=abc%3D; mb_backoffice_session2=x', 'mb_backoffice_session'), 'abc=');
  assert.equal(readCookie('', 'mb_backoffice_session'), null);
});

test('every API route needs a session; health does not', async () => {
  const a = await app();
  assert.equal((await a.inject('/health')).statusCode, 200);
  for (const url of ['/backoffice/v1/arbitrage', '/backoffice/v1/auth/me', '/backoffice/v1/admins', '/backoffice/v1/exchange/ws']) {
    const res = await a.inject(url);
    assert.equal(res.statusCode, 401, url);
    assert.deepEqual(res.json(), { error: 'not signed in' });
  }
});

test('signing in sets a locked-down session cookie that opens the API', async () => {
  const a = await app();
  const res = await login(a, { username: 'Root', password: 'correct horse battery' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { admin: { id: 1, username: 'root' } });
  const cookie = res.headers['set-cookie'];
  assert.match(cookie, /^mb_backoffice_session=t1; Path=\/backoffice\/v1; HttpOnly; SameSite=Strict; Max-Age=3600$/);

  const me = await a.inject({ url: '/backoffice/v1/auth/me', headers: { cookie: 'mb_backoffice_session=t1' } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().admin.username, 'root');
});

test('behind HTTPS the cookie is Secure', async () => {
  const a = await app();
  const res = await login(a, { username: 'root', password: 'correct horse battery' }, { 'x-forwarded-proto': 'https' });
  assert.match(res.headers['set-cookie'], /; Secure$/);
});

test('a wrong password says nothing about which half was wrong, and repeated ones are throttled', async () => {
  const a = await app();
  const wrong = await login(a, { username: 'root', password: 'nope nope nope' });
  const unknown = await login(a, { username: 'ghost', password: 'nope nope nope' });
  assert.equal(wrong.statusCode, 401);
  assert.deepEqual(wrong.json(), unknown.json());
  for (let i = 0; i < 4; i++) await login(a, { username: 'root', password: 'nope nope nope' });
  const blocked = await login(a, { username: 'root', password: 'correct horse battery' });
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
});

test('a missing field is a 400, not a failed attempt', async () => {
  const a = await app();
  assert.equal((await login(a, { username: 'root' })).statusCode, 400);
});

test('signing out ends the session and clears the cookie', async () => {
  const auth = fakeAuth();
  const a = await app(auth);
  await login(a, { username: 'root', password: 'correct horse battery' });
  const out = await a.inject({ method: 'POST', url: '/backoffice/v1/auth/logout', headers: { cookie: 'mb_backoffice_session=t1' } });
  assert.equal(out.statusCode, 204);
  assert.match(out.headers['set-cookie'], /Max-Age=0/);
  assert.equal(auth.sessions.size, 0);
  const me = await a.inject({ url: '/backoffice/v1/auth/me', headers: { cookie: 'mb_backoffice_session=t1' } });
  assert.equal(me.statusCode, 401);
});
