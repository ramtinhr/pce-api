import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';

// A 32-byte key, and a blob the *bot* encrypted under it
// (marketbot/internal/provider/registration/credentials_test.go holds the
// mirror of this pair, encrypted by this side). The two implementations are one
// contract: this side writes iv|tag|ciphertext and Go's GCM wants
// nonce + ciphertext||tag, so they agree only because each reorders. Pinning a
// blob from the other language is the only test that catches them drifting
// together - which in production reads as venues quietly registering read-only.
const KEY = 'a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s=';
const GO_ENCRYPTED = 'enc:v1:xk0SdlAPye/af/y2O9L6/ZODZE0FaG7o8RopnLDyrEDrDdNpe3g38oCLzAQlt+g=';
const GO_PLAINTEXT = 'tbd_secret_5e1a9c74';

const INTENT = { 'x-marketbot-intent': 'provider-settings' };

/**
 * Just enough Postgres for the providers table: rows in a Map, and the four
 * statements the routes issue matched by shape rather than parsed.
 */
function fakePg(initial = []) {
  const rows = new Map(initial.map((r) => [r.code, { config: {}, is_active: false, ...r }]));
  return {
    rows,
    async query(sql, params = []) {
      if (/SELECT \* FROM providers WHERE code/.test(sql)) {
        const row = rows.get(params[0]);
        return { rows: row ? [row] : [] };
      }
      if (/SELECT \* FROM providers ORDER BY code/.test(sql)) {
        return { rows: [...rows.values()].sort((a, b) => a.code.localeCompare(b.code)) };
      }
      if (/INSERT INTO providers/.test(sql)) {
        const [code, name, base_url] = params;
        const row = { id: `id-${code}`, code, name, base_url, is_active: false, config: {} };
        rows.set(code, row);
        return { rows: [row] };
      }
      if (/UPDATE providers SET config/.test(sql)) {
        rows.get(params[1]).config = JSON.parse(params[0]);
        return { rows: [] };
      }
      if (/UPDATE providers SET is_active/.test(sql)) {
        rows.get(params[1]).is_active = params[0];
        return { rows: [] };
      }
      if (/UPDATE providers SET/.test(sql)) {
        const row = rows.get(params[params.length - 1]);
        // name = $1 [, is_active = $2]
        if (/name = \$1/.test(sql)) row.name = params[0];
        if (/is_active = \$(\d)/.test(sql)) row.is_active = params[/name = \$1/.test(sql) ? 1 : 0];
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

// No bot: config reads answer null, so reloads fail and the page is told so.
function fakeRedis({ config = null } = {}) {
  const store = new Map();
  if (config) store.set('marketbot:bot:config', JSON.stringify(config));
  return {
    async get(key) { return store.get(key) ?? null; },
    async ping() { return 'PONG'; },
    async rpush() { return 1; },
    duplicate() { return { async blpop() { return null; }, disconnect() {} }; },
  };
}

async function appWith(pg, { config = null } = {}) {
  return buildApp({ pg, redis: fakeRedis({ config }), logger: false });
}

const wallexRow = { id: 'id-wallex', code: 'wallex', name: 'Wallex', base_url: 'https://api.wallex.ir/v1', is_active: true, config: {} };

test('a credential the bot encrypted is readable here, and is never served in the clear', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  process.env.CREDENTIALS_KEY = KEY;

  const pg = fakePg([{ ...wallexRow, config: { api_key: GO_ENCRYPTED } }]);
  const app = await appWith(pg);

  const res = await app.inject('/api/v1/providers/settings/wallex');
  assert.equal(res.statusCode, 200);

  const [apiKey] = res.json().provider.credentials;
  assert.equal(apiKey.stored, true);
  assert.equal(apiKey.unreadable, false);
  assert.equal(apiKey.length, GO_PLAINTEXT.length);
  assert.match(apiKey.mask, /9c74$/);

  // The value itself, and the ciphertext, are both absent from the response.
  assert.ok(!res.payload.includes(GO_PLAINTEXT));
  assert.ok(!res.payload.includes(GO_ENCRYPTED));
});

test('a stored credential round-trips and is written encrypted, not as given', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  process.env.CREDENTIALS_KEY = KEY;

  const pg = fakePg([wallexRow]);
  const app = await appWith(pg);

  const res = await app.inject({
    method: 'PUT',
    url: '/api/v1/providers/settings/wallex/credentials',
    headers: INTENT,
    payload: { api_key: 'wlx_plaintext_key_123' },
  });
  assert.equal(res.statusCode, 200);

  const stored = pg.rows.get('wallex').config.api_key;
  assert.ok(stored.startsWith('enc:v1:'), `stored as ${stored}`);
  assert.ok(!stored.includes('wlx_plaintext_key_123'));

  // And the reply describes it without restating it.
  const [apiKey] = res.json().provider.credentials;
  assert.equal(apiKey.stored, true);
  assert.match(apiKey.mask, /_123$/);
});

test('an unreadable credential is reported as such, not as absent', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  // A different valid key: the stored blob will fail its authentication tag.
  process.env.CREDENTIALS_KEY = 'b29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb28=';

  const pg = fakePg([{ ...wallexRow, config: { api_key: GO_ENCRYPTED } }]);
  const app = await appWith(pg);

  const [apiKey] = (await app.inject('/api/v1/providers/settings/wallex')).json().provider.credentials;
  assert.equal(apiKey.stored, true);
  assert.equal(apiKey.unreadable, true);
  assert.equal(apiKey.mask, null);
});

test('mutations need the intent header', async () => {
  const pg = fakePg([wallexRow]);
  const app = await appWith(pg);

  for (const [method, url, payload] of [
    ['POST', '/api/v1/providers/settings', { code: 'bitpin' }],
    ['PATCH', '/api/v1/providers/settings/wallex', { name: 'Renamed' }],
    ['POST', '/api/v1/providers/settings/wallex/deactivate', undefined],
    ['PUT', '/api/v1/providers/settings/wallex/credentials', { api_key: 'x' }],
    ['DELETE', '/api/v1/providers/settings/wallex/credentials/api_key', undefined],
  ]) {
    const res = await app.inject({ method, url, payload });
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.match(res.json().error, /x-marketbot-intent/);
  }
  assert.equal(pg.rows.get('wallex').name, 'Wallex', 'nothing was written');
});

test('only codes the bot has a package for can be added', async () => {
  const pg = fakePg([]);
  const app = await appWith(pg);

  const bad = await app.inject({ method: 'POST', url: '/api/v1/providers/settings', headers: INTENT, payload: { code: 'binance' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /unknown provider code/);

  const good = await app.inject({ method: 'POST', url: '/api/v1/providers/settings', headers: INTENT, payload: { code: 'bitpin' } });
  assert.equal(good.statusCode, 201);
  // Inactive until someone enters its credentials: registering a keyless venue
  // starts it being polled and health-checked for nothing.
  assert.equal(good.json().provider.is_active, false);
  assert.equal(pg.rows.get('bitpin').name, 'Bitpin');

  const again = await app.inject({ method: 'POST', url: '/api/v1/providers/settings', headers: INTENT, payload: { code: 'bitpin' } });
  assert.equal(again.statusCode, 409);
});

test('a host override must be an https origin and nothing more', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  process.env.CREDENTIALS_KEY = KEY;

  const pg = fakePg([wallexRow]);
  const app = await appWith(pg);

  for (const base_url of [
    'http://api.wallex.ir/v1',
    'https://user:pw@api.wallex.ir/v1',
    'https://api.wallex.ir/v1?next=evil',
    'nonsense',
  ]) {
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/providers/settings/wallex/credentials', headers: INTENT, payload: { base_url },
    });
    assert.equal(res.statusCode, 400, base_url);
  }
  assert.deepEqual(pg.rows.get('wallex').config, {});

  const ok = await app.inject({
    method: 'PUT', url: '/api/v1/providers/settings/wallex/credentials', headers: INTENT,
    payload: { base_url: 'https://sandbox.wallex.ir/v1/' },
  });
  assert.equal(ok.statusCode, 200);
  // Stored without the trailing slash - every call site appends a path.
  assert.equal(pg.rows.get('wallex').config.base_url, 'https://sandbox.wallex.ir/v1');
});

test('a field the venue does not have is refused rather than stored', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  process.env.CREDENTIALS_KEY = KEY;

  const app = await appWith(fakePg([wallexRow]));
  // Wallex authenticates with a key alone; a secret would sit in the row
  // unread, looking configured.
  const res = await app.inject({
    method: 'PUT', url: '/api/v1/providers/settings/wallex/credentials', headers: INTENT, payload: { api_secret: 'x' },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /has no field "api_secret"/);
});

test('activation is saved even when the bot cannot be told about it', async () => {
  const pg = fakePg([{ ...wallexRow, is_active: false }]);
  const app = await appWith(pg);

  const res = await app.inject({ method: 'POST', url: '/api/v1/providers/settings/wallex/activate', headers: INTENT });
  assert.equal(res.statusCode, 200);
  assert.equal(pg.rows.get('wallex').is_active, true);

  // The row is written; the page is told plainly that the running bot has not
  // picked it up, rather than the write being reported as a failure.
  assert.equal(res.json().reload.ok, false);
  assert.match(res.json().reload.error, /marketbot serve|did not answer/);
});

test('abanprime cannot be activated without the host the bot needs', async () => {
  const pg = fakePg([{ id: 'id-abanprime', code: 'abanprime', name: 'Aban Tether Prime', base_url: '', is_active: false, config: {} }]);
  const app = await appWith(pg);

  const res = await app.inject({ method: 'POST', url: '/api/v1/providers/settings/abanprime/activate', headers: INTENT });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /API host/);
  assert.equal(pg.rows.get('abanprime').is_active, false);
});

test('the page is told where the running bot is getting each credential', async (t) => {
  t.after(() => { delete process.env.CREDENTIALS_KEY; });
  process.env.CREDENTIALS_KEY = KEY;

  const app = await appWith(fakePg([wallexRow]), {
    config: {
      published_at: '2026-09-19T10:00:00Z',
      providers: [{ code: 'wallex', circuit_state: 'closed', credentials: { api_key: 'environment' }, urls: { base_url: 'https://api.wallex.ir/v1' } }],
    },
  });

  const [apiKey] = (await app.inject('/api/v1/providers/settings/wallex')).json().provider.credentials;
  // Nothing is stored here, but the bot has a key from its own .env - saying
  // "not set" would send someone pasting a key that was never missing.
  assert.equal(apiKey.stored, false);
  assert.equal(apiKey.active_source, 'environment');
});

test('without CREDENTIALS_KEY the page still lists and activates, and says why it cannot store', async () => {
  delete process.env.CREDENTIALS_KEY;
  const pg = fakePg([wallexRow]);
  const app = await appWith(pg);

  const list = await app.inject('/api/v1/providers/settings');
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().credentials_available, false);

  const res = await app.inject({
    method: 'PUT', url: '/api/v1/providers/settings/wallex/credentials', headers: INTENT, payload: { api_key: 'x' },
  });
  assert.equal(res.statusCode, 503);
  assert.match(res.json().error, /CREDENTIALS_KEY/);
});
