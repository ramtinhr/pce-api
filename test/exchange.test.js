import { financialFake } from './financialFake.js';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';

import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';
import { normalizeOrderRequest } from '../src/shared/infrastructure/exchange.js';

const DEMO = '11111111-1111-4111-8111-111111111111';
const REAL = '22222222-2222-4222-8222-222222222222';
const INTENT = { 'x-marketbot-intent': 'market-order','idempotency-key':'exchange-test-key' };

/** The bridge's surface, with the engine's answers decided by `answer`. */
class FakeExchange extends EventEmitter {
  constructor(answer) {
    super();
    this.answer = answer;
    this.sent = [];
    this.books = new Map();
  }
  status() {
    return { configured: true, connected: true, error: null, since: null };
  }
  depth(symbol) {
    return this.books.get(symbol) ?? null;
  }
  symbols() {
    return [...this.books.keys()];
  }
  tradingMode() {
    return [...this.books.values()][0]?.trading_mode ?? null;
  }
  async place(value) {
    this.sent.push({ kind: 'place', ...value });
    return this.answer(value);
  }
  async cancel(value) {
    this.sent.push({ kind: 'cancel', ...value });
    return this.answer(value);
  }
  async close() {}
}

/** Answers the handful of queries the routes make, by what they select from. */
function fakePg({ missingTables = false } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (missingTables) throw Object.assign(new Error('relation "exchange.users" does not exist'), { code: '42P01' });
      if (sql.includes('FROM exchange.users WHERE id')) {
        if (params[0] === DEMO) return { rows: [{ id: DEMO, username: 'demo', display_name: 'Demo trader', is_demo: true }] };
        if (params[0] === REAL) return { rows: [{ id: REAL, username: 'real', display_name: 'Real', is_demo: false }] };
        return { rows: [] };
      }
      if (sql.includes('FROM exchange.wallets WHERE user_id = $1')) {
        return { rows: [{ asset: 'IRT', available: 5, locked: 0 }] };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

const quietRedis = {
  async get() { return null; },
  async ping() { return 'PONG'; },
  async smembers() { return []; },
  async scan() { return ['0', []]; },
  async mget() { return []; },
};

const order = (over = {}) => ({
  id: 'o1', user_id: DEMO, symbol: 'USDT_IRT', side: 'buy', price: '100000', quantity: '2',
  filled_quantity: '0', filled_quote: '0', status: 'open', ...over,
});

async function app(opts = {}) {
  const exchange = opts.exchange ?? new FakeExchange(() => ({ command_id: 'c', rejected_reason: '', orders: [order()], trades: [] }));
  const pg = opts.pg ?? fakePg();
  const a = await buildApp({ financialRequests:financialFake, pg, redis: quietRedis, exchange, logger: false, auth: ALLOW_ALL });
  return { app: a, exchange, pg };
}

test('order requests are checked before anything is sent', () => {
  const ok = normalizeOrderRequest({ symbol: 'usdt_irt', side: 'buy', user_id: DEMO, price: '100000.5', quantity: '0.12345678' });
  assert.deepEqual(ok.value, { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '100000.5', quantity: '0.12345678' });

  const bad = [
    { symbol: 'USDT', side: 'buy', user_id: DEMO, price: '1', quantity: '1' },
    { symbol: 'USDT_IRT', side: 'hold', user_id: DEMO, price: '1', quantity: '1' },
    { symbol: 'USDT_IRT', side: 'buy', user_id: 'me', price: '1', quantity: '1' },
    { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '0', quantity: '1' },
    { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '1', quantity: '0.000000001' },
    { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '1e5', quantity: '1' },
  ];
  for (const body of bad) assert.ok(normalizeOrderRequest(body).error, JSON.stringify(body));
});

test('placing needs the page intent header, a valid order and a demo user', async () => {
  const { app: a, exchange } = await app();
  const body = { user_id: DEMO, symbol: 'USDT_IRT', side: 'buy', price: '100000', quantity: '2' };

  let res = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', payload: body });
  assert.equal(res.statusCode, 403);

  res = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT, payload: { ...body, price: 'x' } });
  assert.equal(res.statusCode, 400);

  res = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT, payload: { ...body, user_id: REAL } });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /demo/);

  res = await a.inject({
    method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { ...body, user_id: '33333333-3333-4333-8333-333333333333' },
  });
  assert.equal(res.statusCode, 404);
  assert.equal(exchange.sent.length, 0, 'nothing reached the engine');

  res = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT, payload: body });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().order.status, 'open');
  assert.deepEqual(exchange.sent.map(({command_id,order_id,...rest})=>rest), [{ kind: 'place', ...body }]);
  assert.match(exchange.sent[0].order_id,/^[0-9a-f-]{36}$/);
  await a.close();
});

test("the engine's refusal comes back as 409 with its reason", async () => {
  const exchange = new FakeExchange(() => ({ command_id: 'c', rejected_reason: 'insufficient_balance', orders: [], trades: [] }));
  const { app: a } = await app({ exchange });
  const res = await a.inject({
    method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { user_id: DEMO, symbol: 'USDT_IRT', side: 'buy', price: '100000', quantity: '2000' },
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().reason, 'insufficient_balance');
  assert.match(res.json().error, /insufficient balance/);
  await a.close();
});

test('without the exchange tables the API says to start the engine', async () => {
  const { app: a } = await app({ pg: fakePg({ missingTables: true }) });
  const res = await a.inject('/backoffice/v1/exchange/users');
  assert.equal(res.statusCode, 503);
  assert.match(res.json().error, /EXCHANGE_ENABLED=true/);
  await a.close();
});

test('without Kafka, demonstrably unsent orders answer 503', async () => {
  const a = await buildApp({ financialRequests:financialFake, pg: fakePg(), redis: quietRedis, logger: false, auth: ALLOW_ALL });
  const res = await a.inject({
    method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { user_id: DEMO, symbol: 'USDT_IRT', side: 'sell', price: '1', quantity: '1' },
  });
  assert.equal(res.statusCode, 503);
  assert.match(res.json().error,/KAFKA_BROKERS/);
  await a.close();
});

// What a top-up credits is tested against real Postgres in users.test.js.
test('test funds are only for demo users', async () => {
  const { app: a, exchange } = await app();
  exchange.books.set('USDT_IRT', { symbol: 'USDT_IRT', last_price: '100000', bids: [], asks: [] });
  const res = await a.inject({ method: 'POST', url: `/backoffice/v1/exchange/users/${REAL}/faucet`, headers: INTENT, payload: { symbol: 'USDT_IRT' } });
  assert.equal(res.statusCode, 403);
  await a.close();
});

test('the websocket streams the book, trades, and the subscribed user\'s orders and balances', async () => {
  const { app: a, exchange } = await app();
  exchange.books.set('USDT_IRT', { symbol: 'USDT_IRT', bids: [{ price: '99000', quantity: '1' }], asks: [] });
  await a.ready();

  // The server speaks first (its status), so the listener goes on before the socket opens.
  const inbox = [];
  const ws = await a.injectWS('/backoffice/v1/exchange/ws', {}, {
    onInit: (socket) => socket.on('message', (raw) => inbox.push(JSON.parse(String(raw)))),
  });
  const waitFor = async (type) => {
    for (;;) {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await once(ws, 'message');
    }
  };

  assert.equal((await waitFor('status')).kafka.connected, true);
  ws.send(JSON.stringify({ type: 'subscribe', symbol: 'USDT_IRT', user_id: DEMO }));
  assert.equal((await waitFor('depth')).depth.bids[0].price, '99000');
  assert.deepEqual((await waitFor('balances')).balances, [{ asset: 'IRT', available: 5, locked: 0 }]);

  // Another user's order fills against the demo user's resting bid.
  exchange.emit('event', {
    symbol: 'USDT_IRT',
    command_id: 'someone-else',
    rejected_reason: '',
    orders: [order({ status: 'filled', filled_quantity: '2' }), order({ id: 'o2', user_id: 'other', side: 'sell' })],
    trades: [{ id: 't1', symbol: 'USDT_IRT', price: '100000', quantity: '2', taker_side: 'sell', buy_user_id: DEMO, sell_user_id: 'other', venue: '' }],
  });
  assert.equal((await waitFor('trades')).trades[0].id, 't1');
  const mine = await waitFor('user');
  assert.deepEqual(mine.orders.map((o) => o.id), ['o1'], "only the subscribed user's orders");
  assert.equal(mine.trades.length, 1);
  await waitFor('balances');

  // A book for another pair is not sent to this client.
  exchange.emit('depth', { symbol: 'BTC_IRT', bids: [], asks: [] });
  exchange.emit('depth', { symbol: 'USDT_IRT', bids: [], asks: [{ price: '101000', quantity: '3' }] });
  assert.equal((await waitFor('depth')).depth.symbol, 'USDT_IRT');

  ws.terminate();
  await a.close();
});

test('status says which mode the exchange trades in and whether the bot would hedge', async () => {
  const exchange = new FakeExchange(() => null);
  exchange.books.set('USDT_IRT', { symbol: 'USDT_IRT', trading_mode: 'live', bids: [], asks: [] });
  const cfg = { published_at: 'x', exchange_hedging: { available: true, enabled: true, simulated: true, max_notional_toman: 5_000_000 } };
  const redis = { ...quietRedis, async get(key) { return key === 'marketbot:bot:config' ? JSON.stringify(cfg) : null; } };
  const a = await buildApp({ financialRequests:financialFake, pg: fakePg(), redis, exchange, logger: false, auth: ALLOW_ALL });
  const body = (await a.inject('/backoffice/v1/exchange/status')).json();
  assert.equal(body.trading_mode, 'live');
  assert.deepEqual(body.hedging, { bot_running: true, available: true, enabled: true, simulated: true, max_notional_toman: 5_000_000 });
  await a.close();

  const offline = await buildApp({ financialRequests:financialFake, pg: fakePg(), redis: quietRedis, exchange, logger: false, auth: ALLOW_ALL });
  assert.deepEqual((await offline.inject('/backoffice/v1/exchange/status')).json().hedging, { bot_running: false });
  await offline.close();
});

test('trades carry the venue order id, so a fill can be traced to the venue', async () => {
  const { app: a, pg } = await app();
  await a.inject('/backoffice/v1/exchange/trades?symbol=USDT_IRT');
  const q = pg.queries.find((x) => x.sql.includes('FROM exchange.trades'));
  assert.match(q.sql, /venue_order_id/);
  await a.close();
});

test('candles are the venues\' midpoint, with volume from trades and a 24h summary', async () => {
  const pg = fakePg();
  const query = pg.query;
  const candleParams = [];
  pg.query = async (sql, params) => {
    if (sql.includes('FROM ticker_snapshots')) {
      candleParams.push(params);
      return params[2] === 86400 * 2
        ? { rows: [{ time: params[3], open: 100, high: 120, low: 90, close: 110 }] }
        : { rows: [{ time: 1800, open: 100, high: 105, low: 99, close: 104 }, { time: 2700, open: 104, high: 104, low: 101, close: 102 }] };
    }
    if (sql.includes('FROM exchange.trades')) {
      return params[1] === 86400 * 2
        ? { rows: [{ time: params[2], volume: 3, quote_volume: 310 }] }
        : { rows: [{ time: '2700', volume: 2, quote_volume: 205 }] };
    }
    return query(sql, params);
  };
  const { app: a } = await app({ pg });

  const res = await a.inject('/backoffice/v1/exchange/candles?symbol=USDT_IRT&interval=15m&limit=2');
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.bucket_seconds, 900);
  assert.deepEqual(body.candles.map((c) => [c.time, c.close, c.volume]), [[1800, 104, 0], [2700, 102, 2]]);
  assert.deepEqual({ ...body.summary, change_pct: Math.round(body.summary.change_pct) }, {
    open: 100, high: 120, low: 90, close: 110, change_pct: 10, volume: 3, quote_volume: 310,
  });
  const candleQuery = candleParams.find((p) => p[2] === 900);
  assert.equal(candleQuery[3] % 900, 0, 'candles start on an interval boundary');

  assert.equal((await a.inject('/backoffice/v1/exchange/candles?symbol=USDT_IRT&interval=2m')).statusCode, 400);
  assert.equal((await a.inject('/backoffice/v1/exchange/candles?symbol=nope')).statusCode, 400);
  await a.close();
});

test('cancel-all says which orders did not cancel, and why', async () => {
  const exchange = new FakeExchange((v) => ({ command_id: 'c', rejected_reason: v.order_id === 'o2' ? 'order_not_found' : '', orders: [], trades: [] }));
  const pg = fakePg();
  const query = pg.query;
  pg.query = async (sql, params) => (sql.includes('FROM exchange.orders WHERE user_id = $1 AND status')
    ? { rows: [{ id: 'o1', symbol: 'USDT_IRT' }, { id: 'o2', symbol: 'USDT_IRT' }] }
    : query(sql, params));
  const { app: a } = await app({ exchange, pg });
  const res = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders/cancel-all', headers: INTENT, payload: { user_id: DEMO } });
  const body = res.json();
  assert.equal(body.cancelled, 1);
  assert.equal(body.failed, 1);
  assert.deepEqual(body.failures, [{ order_id: 'o2', reason: 'order_not_found', error: 'no such open order for this user' }]);
  await a.close();
});

// The bot's cached exchange balances, as Redis would hand them back.
function balancesRedis(entries) {
  const values = entries.map((e) => JSON.stringify(e));
  return {
    ...quietRedis,
    async scan() { return ['0', entries.map((e) => `marketbot:balances:${e.provider}`)]; },
    async mget() { return values; },
  };
}

async function liveApp(entries) {
  const exchange = new FakeExchange(() => ({ command_id: 'c', rejected_reason: '', orders: [order()], trades: [] }));
  exchange.books.set('USDT_IRT', { symbol: 'USDT_IRT', trading_mode: 'live', asks: [], bids: [] });
  const a = await buildApp({ financialRequests:financialFake, pg: fakePg(), redis: balancesRedis(entries), exchange, logger: false, auth: ALLOW_ALL });
  return { app: a, exchange };
}

const realEntries = [
  { provider: 'abanprime', balances: [{ Asset: 'IRT', Free: 300000, Locked: 0 }, { Asset: 'USDT', Free: 0, Locked: 6 }] },
  { provider: 'nobitex', balances: [{ Asset: 'IRR', Free: 2000000, Locked: 0 }, { Asset: 'USDT', Free: 1.5, Locked: 0 }] },
  { provider: 'bitpin', error: 'timed out', balances: [] },
];

test('real balances are summed per asset across exchanges, Rial read as Toman', async () => {
  const { app: a } = await liveApp(realEntries);
  const body = (await a.inject('/backoffice/v1/exchange/real-balances')).json();
  assert.equal(body.trading_mode, 'live');
  const irt = body.balances.find((b) => b.asset === 'IRT');
  assert.equal(irt.available, 300000 + 200000, '2,000,000 Rial is 200,000 Toman');
  assert.deepEqual(irt.venues.map((v) => v.provider), ['abanprime', 'nobitex']);
  assert.equal(body.balances.find((b) => b.asset === 'USDT').available, 1.5);
  assert.deepEqual(body.unavailable, ['bitpin'], 'an unreadable venue is named, not silently left out');
});

test('live mode: no test funds, and no order bigger than the real balance', async () => {
  const { app: a, exchange } = await liveApp(realEntries);

  const faucet = await a.inject({ method: 'POST', url: `/backoffice/v1/exchange/users/${DEMO}/faucet`, headers: INTENT, payload: { symbol: 'USDT_IRT' } });
  assert.equal(faucet.statusCode, 403);
  assert.match(faucet.json().error, /live mode/);

  // 3 USDT at 233,000 is 699,000 Toman against 500,000 real.
  const tooBig = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '233000', quantity: '3' } });
  assert.equal(tooBig.statusCode, 409);
  assert.equal(tooBig.json().reason, 'insufficient_real_balance');
  const sellTooMuch = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { symbol: 'USDT_IRT', side: 'sell', user_id: DEMO, price: '233000', quantity: '2' } });
  assert.equal(sellTooMuch.statusCode, 409, 'only 1.5 USDT is free for real');
  assert.equal(exchange.sent.length, 0, 'nothing reached the engine');

  const fits = await a.inject({ method: 'POST', url: '/backoffice/v1/exchange/orders', headers: INTENT,
    payload: { symbol: 'USDT_IRT', side: 'buy', user_id: DEMO, price: '233000', quantity: '2' } });
  assert.equal(fits.statusCode, 201);
  assert.equal(exchange.sent.length, 1);
});
