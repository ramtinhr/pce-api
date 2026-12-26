import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';

// Just enough of ioredis for the paths under test: config reads and the job
// queue. `answer` decides what the "bot" replies to a job, or null for silence.
function fakeRedis({ config = null, answer = null } = {}) {
  const store = new Map();
  if (config) store.set('marketbot:bot:config', JSON.stringify(config));
  const lists = new Map();

  const redis = {
    pushed: [],
    async get(key) {
      return store.get(key) ?? null;
    },
    async smembers() {
      return [];
    },
    async scan() {
      return ['0', []];
    },
    async mget() {
      return [];
    },
    async ping() {
      return 'PONG';
    },
    async rpush(key, value) {
      redis.pushed.push(JSON.parse(value));
      const job = JSON.parse(value);
      const reply = answer ? answer(job) : null;
      if (reply) lists.set(`marketbot:rpc:response:${job.id}`, JSON.stringify(reply));
      return 1;
    },
    duplicate() {
      return {
        async blpop(key) {
          const v = lists.get(key);
          return v ? [key, v] : null;
        },
        disconnect() {},
      };
    },
  };
  return redis;
}

const fakePg = { async query() { return { rows: [] }; } };

const botConfig = {
  published_at: '2026-09-14T10:00:00Z',
  fees: {},
  default_fee_pct: 0.3,
  traded_symbols: ['USDT_IRT'],
  providers: [{ code: 'wallex' }],
  order_limits: {
    USDT_IRT: [
      { provider: 'nobitex', tradable: true, min_order_qty: 1 },
      { provider: 'ramzinex', tradable: true, min_order_qty: 0.44 },
      { provider: 'bitpin', tradable: false, min_order_qty: 9 },
    ],
  },
};

test('health answers without touching dependencies', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  const res = await app.inject('/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok' });
});

test('endpoints needing the bot say so when it is not running', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  for (const url of ['/backoffice/v1/order-limits', '/backoffice/v1/arbitrage', '/backoffice/v1/providers']) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 503, url);
    assert.match(res.json().error, /marketbot serve/);
  }
});

test('order limits: the strictest venue that lists the pair sets the floor', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis({ config: botConfig }), logger: false, auth: ALLOW_ALL });
  const body = (await app.inject('/backoffice/v1/order-limits')).json();
  assert.equal(body.strictest_min_order_qty, 1);
  assert.equal(body.strictest_provider, 'nobitex');
});

test('order audit validates before spending a job', async () => {
  const redis = fakeRedis({ config: botConfig });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  assert.equal((await app.inject('/backoffice/v1/order-audit?limit=0')).statusCode, 400);
  assert.equal((await app.inject('/backoffice/v1/order-audit?execution_id=x')).statusCode, 400);
  assert.equal(redis.pushed.length, 0);
});

test('order audit passes options to the bot in its own field names', async () => {
  const redis = fakeRedis({ config: botConfig, answer: () => ({ ok: true, status: 200, data: { trades: [] } }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  const id = '3207138b-dc40-497d-b406-82714fd7ca49';
  const res = await app.inject(`/backoffice/v1/order-audit?limit=5&include_simulated=true&execution_id=${id}&qty_tolerance_pct=bad`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { trades: [] });
  assert.equal(redis.pushed[0].method, 'order_audit');
  assert.deepEqual(redis.pushed[0].params, { IncludeSimulated: true, IncludeUnplaced: false, Limit: 5, ExecutionID: id });
});

test('a bot-side failure keeps its status', async () => {
  const redis = fakeRedis({ config: botConfig, answer: () => ({ ok: false, status: 500, error: 'no startup baseline' }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  const res = await app.inject('/backoffice/v1/arbitrage-executions/trade-report');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: 'no startup baseline' });
});

test('a silent bot times out as 504 rather than hanging', async () => {
  const redis = fakeRedis({ config: botConfig });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  await assert.rejects(app.bot.call('providers.status', {}, { timeoutMs: 1 }), (err) => err.statusCode === 504);
});

test('only the API is served: the dashboard lives in marketbot-web', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  for (const url of ['/', '/dashboard', '/static/app.js', '/backoffice/v1/nope']) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 404, url);
    assert.ok(res.json().error, `${url} should answer the JSON error shape`);
  }
});

test('CORS preflight admits every method and header the dashboard sends', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  const res = await app.inject({
    method: 'OPTIONS',
    url: '/backoffice/v1/providers/settings/wallex',
    headers: {
      origin: 'https://dashboard.example',
      'access-control-request-method': 'PATCH',
      'access-control-request-headers': 'content-type,x-marketbot-intent',
    },
  });
  assert.equal(res.statusCode, 204);
  assert.match(res.headers['access-control-allow-methods'], /PATCH/);
  assert.match(res.headers['access-control-allow-headers'], /x-marketbot-intent/i);
});

test('projection filters reject bad input before querying', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  for (const q of ['sort=evil', 'simulated=maybe', 'from=garbage', 'min_net_profit=abc']) {
    const res = await app.inject(`/backoffice/v1/opportunity-projections?${q}`);
    assert.equal(res.statusCode, 400, q);
  }
});

const manualConfig = {
  ...botConfig,
  traded_symbols: ['USDT_IRT', 'BTC_IRT'],
  providers: [{ code: 'wallex' }, { code: 'nobitex' }],
  manual_orders: { available: true, enabled: true, max_notional_toman: 5000000 },
};
const INTENT = { 'x-marketbot-intent': 'manual-order' };
const placeBody = {
  symbol: 'usdt_irt',
  side: 'BUY',
  quantity: 2,
  providers: ['Wallex'],
  client_request_id: '0f6c2a8e-5d1b-4c1f-9a53-1f1e7c7d9a10',
  expected_avg_price: 230000,
  expected_quantity: 2,
};

test('manual quote validates before spending a job and forwards in bot field names', async () => {
  const redis = fakeRedis({ config: manualConfig, answer: () => ({ ok: true, status: 200, data: { legs: [] } }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });

  for (const body of [{ symbol: 'USDT_IRT', side: 'buy' }, { symbol: 'FOO_IRT', side: 'buy', quantity: 1 }, { symbol: 'USDT_IRT', side: 'buy', price: -1 }, { symbol: 'USDT_IRT', side: 'buy', quantity: 1, providers: ['kraken'] }]) {
    const res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders/quote', headers: INTENT, payload: body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(redis.pushed.length, 0);

  const res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders/quote', headers: INTENT, payload: { symbol: 'usdt_irt', side: 'sell', price: '231000', rest_remainder: true } });
  assert.equal(res.statusCode, 200);
  assert.equal(redis.pushed[0].method, 'manual_order.quote');
  assert.deepEqual(redis.pushed[0].params, {
    symbol: 'USDT_IRT', side: 'sell', price: 231000, quantity: 0, providers: [], rest_remainder: false, cancel_after_seconds: 0,
  });
});

test('placing a manual order needs the intent header, an enabled desk and a preview', async () => {
  const redis = fakeRedis({ config: manualConfig, answer: () => ({ ok: true, status: 200, data: { order: {}, legs: [] } }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });

  let res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders', payload: placeBody });
  assert.equal(res.statusCode, 403, 'no intent header');

  res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders', headers: INTENT, payload: { ...placeBody, expected_avg_price: 0 } });
  assert.equal(res.statusCode, 400, 'no preview figures');
  assert.equal(redis.pushed.length, 0);

  res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders', headers: INTENT, payload: placeBody });
  assert.equal(res.statusCode, 201);
  assert.equal(redis.pushed[0].method, 'manual_order.place');
  assert.equal(redis.pushed[0].params.client_request_id, placeBody.client_request_id);
  assert.deepEqual(redis.pushed[0].params.providers, ['wallex']);

  const disabled = fakeRedis({ config: { ...manualConfig, manual_orders: { available: true, enabled: false } } });
  const app2 = await buildApp({ pg: fakePg, redis: disabled, logger: false, auth: ALLOW_ALL });
  res = await app2.inject({ method: 'POST', url: '/backoffice/v1/manual-orders', headers: INTENT, payload: placeBody });
  assert.equal(res.statusCode, 403);
  assert.equal(disabled.pushed.length, 0);
});

test('a bot without the manual desk is reported, not sent unknown jobs', async () => {
  const redis = fakeRedis({ config: botConfig });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  const res = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders/quote', headers: INTENT, payload: { symbol: 'USDT_IRT', side: 'buy', quantity: 1 } });
  assert.equal(res.statusCode, 503);
  assert.equal(redis.pushed.length, 0);
});

test('manual cancel checks ids and intent, and a refused placement keeps its status', async () => {
  const redis = fakeRedis({ config: manualConfig, answer: (job) => job.method === 'manual_order.place'
    ? { ok: false, status: 409, error: 'the books moved' }
    : { ok: true, status: 200, data: { order: {}, legs: [] } } });
  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  const id = '3207138b-dc40-497d-b406-82714fd7ca49';

  assert.equal((await app.inject({ method: 'POST', url: `/backoffice/v1/manual-orders/${id}/cancel` })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders/nope/cancel', headers: INTENT })).statusCode, 400);
  const res = await app.inject({ method: 'POST', url: `/backoffice/v1/manual-orders/${id}/cancel`, headers: INTENT, payload: {} });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(redis.pushed[0].params, { order_id: id, leg_id: '' });

  const placed = await app.inject({ method: 'POST', url: '/backoffice/v1/manual-orders', headers: INTENT, payload: placeBody });
  assert.equal(placed.statusCode, 409);
  assert.deepEqual(placed.json(), { error: 'the books moved' });
});

test('manual order list groups legs under their order and hides the stored plan', async () => {
  const id = '3207138b-dc40-497d-b406-82714fd7ca49';
  const pg = {
    async query(sql) {
      if (sql.includes('count(*) AS total FROM manual_orders')) return { rows: [{ total: '1' }] };
      if (sql.includes('FROM manual_orders')) return { rows: [{ id, status: 'open', plan: '{"legs":[]}', error_message: '' }] };
      if (sql.includes('FROM manual_order_legs')) return { rows: [{ id: 'l1', manual_order_id: id, provider: 'wallex' }] };
      return { rows: [] };
    },
  };
  const app = await buildApp({ pg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  const body = (await app.inject('/backoffice/v1/manual-orders')).json();
  assert.equal(body.count, 1);
  assert.equal(body.orders[0].plan, undefined);
  assert.equal(body.orders[0].error_message, undefined);
  assert.equal(body.orders[0].legs[0].provider, 'wallex');
  assert.equal((await app.inject('/backoffice/v1/manual-orders?status=evil')).statusCode, 400);
});

test('provider quotes are served from Redis and config alone, with no bot job', async () => {
  const redis = fakeRedis({ config: { ...botConfig, providers: [{ code: 'wallex' }, { code: 'nobitex' }] } });
  const ts = new Date().toISOString();
  const snapshot = { tickers: { wallex: { BestBid: 233300, BestAsk: 233320, BidSize: 1, AskSize: 1, Timestamp: ts } } };
  const get = redis.get;
  redis.get = async (key) => (key === 'marketbot:prices:USDT_IRT' ? JSON.stringify(snapshot) : get(key));

  const app = await buildApp({ pg: fakePg, redis, logger: false, auth: ALLOW_ALL });
  const res = await app.inject('/backoffice/v1/provider-quotes?symbol=USDT_IRT');
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.symbol, 'USDT_IRT');
  assert.deepEqual(body.providers.map((p) => [p.code, p.status]), [['nobitex', 'no_quote'], ['wallex', 'live']]);
  assert.equal(body.providers[1].bid, 233300);
  assert.equal(body.providers[1].ask, 233320);
  assert.equal(redis.pushed.length, 0, 'must not queue a live exchange call');

  // A pair with nothing cached is still a list of venues, not a 404.
  const empty = (await app.inject('/backoffice/v1/provider-quotes?symbol=BTC_IRT')).json();
  assert.ok(empty.providers.every((p) => p.status === 'no_quote'));
});

test('manual orders page within a status, break timestamp ties and clamp stale pages', async t => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  const app = await buildApp({ pg, redis: fakeRedis(), logger: false, auth: ALLOW_ALL });
  t.after(async () => { await app.close(); await pg.close(); });
  await pg.exec(`
    CREATE TABLE manual_orders(id uuid PRIMARY KEY, created_at timestamptz, status text);
    CREATE TABLE manual_order_legs(manual_order_id uuid, provider text);
    INSERT INTO manual_orders SELECT lpad(i::text,32,'0')::uuid, now(),
      CASE WHEN i=3 THEN 'filled' ELSE 'open' END FROM generate_series(1,5) i;
    INSERT INTO manual_order_legs SELECT id,'wallex' FROM manual_orders;
  `);
  const list = async query => {
    const response = await app.inject('/backoffice/v1/manual-orders?' + query);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const first = await list('status=open&page_size=2');
  const second = await list('status=open&page_size=2&page=2');
  assert.deepEqual(first.orders.map(o => o.id.slice(-1)), ['5','4']);
  assert.deepEqual(second.orders.map(o => o.id.slice(-1)), ['2','1']);
  assert.deepEqual([second.page, second.page_size, second.count, second.total, second.total_pages], [2,2,2,4,2]);
  assert.ok(second.orders.every(o => o.legs.length === 1 && o.legs[0].manual_order_id === o.id));
  const last = await list('limit=2&page=3');
  assert.deepEqual([last.count,last.total,last.total_pages],[1,5,3]);
  await pg.exec("UPDATE manual_orders SET status='filled' WHERE right(id::text,1) IN ('1','2')");
  assert.equal((await list('status=open&page_size=2&page=2')).page,1);
  const empty = await list('status=failed&page=2');
  assert.deepEqual([empty.page,empty.total,empty.total_pages,empty.orders],[1,0,0,[]]);
});
