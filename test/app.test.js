import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';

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
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false });
  const res = await app.inject('/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok' });
});

test('endpoints needing the bot say so when it is not running', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false });
  for (const url of ['/api/v1/order-limits', '/api/v1/arbitrage', '/api/v1/providers']) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 503, url);
    assert.match(res.json().error, /marketbot serve/);
  }
});

test('order limits: the strictest venue that lists the pair sets the floor', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis({ config: botConfig }), logger: false });
  const body = (await app.inject('/api/v1/order-limits')).json();
  assert.equal(body.strictest_min_order_qty, 1);
  assert.equal(body.strictest_provider, 'nobitex');
});

test('order audit validates before spending a job', async () => {
  const redis = fakeRedis({ config: botConfig });
  const app = await buildApp({ pg: fakePg, redis, logger: false });
  assert.equal((await app.inject('/api/v1/order-audit?limit=0')).statusCode, 400);
  assert.equal((await app.inject('/api/v1/order-audit?execution_id=x')).statusCode, 400);
  assert.equal(redis.pushed.length, 0);
});

test('order audit passes options to the bot in its own field names', async () => {
  const redis = fakeRedis({ config: botConfig, answer: () => ({ ok: true, status: 200, data: { trades: [] } }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false });
  const id = '3207138b-dc40-497d-b406-82714fd7ca49';
  const res = await app.inject(`/api/v1/order-audit?limit=5&include_simulated=true&execution_id=${id}&qty_tolerance_pct=bad`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { trades: [] });
  assert.equal(redis.pushed[0].method, 'order_audit');
  assert.deepEqual(redis.pushed[0].params, { IncludeSimulated: true, IncludeUnplaced: false, Limit: 5, ExecutionID: id });
});

test('a bot-side failure keeps its status', async () => {
  const redis = fakeRedis({ config: botConfig, answer: () => ({ ok: false, status: 500, error: 'no startup baseline' }) });
  const app = await buildApp({ pg: fakePg, redis, logger: false });
  const res = await app.inject('/api/v1/arbitrage-executions/trade-report');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: 'no startup baseline' });
});

test('a silent bot times out as 504 rather than hanging', async () => {
  const redis = fakeRedis({ config: botConfig });
  const app = await buildApp({ pg: fakePg, redis, logger: false });
  await assert.rejects(app.bot.call('providers.status', {}, { timeoutMs: 1 }), (err) => err.statusCode === 504);
});

test('dashboard pages and assets are served; the rest of web/ is not', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false });
  assert.equal((await app.inject('/dashboard')).statusCode, 200);
  assert.equal((await app.inject('/static/app.js')).statusCode, 200);
  assert.equal((await app.inject('/dashboard.html')).statusCode, 404);
  assert.equal((await app.inject('/api/v1/nope')).statusCode, 404);
});

test('projection filters reject bad input before querying', async () => {
  const app = await buildApp({ pg: fakePg, redis: fakeRedis(), logger: false });
  for (const q of ['sort=evil', 'simulated=maybe', 'from=garbage', 'min_net_profit=abc']) {
    const res = await app.inject(`/api/v1/opportunity-projections?${q}`);
    assert.equal(res.statusCode, 400, q);
  }
});
