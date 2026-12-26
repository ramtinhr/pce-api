import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import tradingRoutes from '../src/customers/http/routes/trading.js';

async function fixture(t) {
  const app = Fastify();
  app.decorate('pg', { query: async () => ({ rows: [{ enabled: true }] }) });
  t.after(() => app.close());
  const state = { entries: {}, tickers: {}, config: { default_fee_pct: 0, providers: [] }, placed: 0 };
  app.decorate('prices', { get: async () => state.tickers });
  app.decorate('bot', { requireConfig: async () => {
    if (!state.config) throw new Error('bot unavailable');
    return state.config;
  } });
  app.decorate('redis', { mget: async (keys) => keys.map((key) => JSON.stringify(state.entries[key.split(':').at(-1)] ?? null)) });
  await app.register(tradingRoutes, {
    requireCustomer: async (req) => { req.customer = { id: 'customer' }; },
    trading: { normalize: (body) => body, place: async () => { state.placed++; return { order: {} }; } },
  });
  const venue = (code, balances, price = 10, extra = {}) => {
    state.tickers[code] = { BestAsk: price, BestBid: price, Timestamp: new Date().toISOString() };
    state.entries[code] = { provider: code, balances, updated_at: new Date().toISOString(), ...extra };
  };
  const get = (quantity) => app.inject(`/trade/pairs?symbol=BTC_IRT${quantity === undefined ? '' : `&quantity=${quantity}`}`);
  return { app, state, venue, get };
}

test('order-size availability combines funded providers, not unrelated assets or locked funds', async (t) => {
  const { venue, get } = await fixture(t);
  venue('a', [{ Asset: 'IRT', Free: 6, Locked: 1000 }, { Asset: 'BTC', Free: '0.6' }]);
  venue('b', [{ Asset: 'IRR', Free: 60 }, { Asset: 'BTC', Free: '0.6' }]);
  assert.deepEqual((await get('1')).json(), { symbol: 'BTC_IRT', can_buy: true, can_sell: true });
  assert.deepEqual((await get('1.20000001')).json(), { symbol: 'BTC_IRT', can_buy: false, can_sell: false });
  venue('b', [{ Asset: 'ETH', Free: 10000 }]);
  assert.deepEqual((await get('1')).json(), { symbol: 'BTC_IRT', can_buy: false, can_sell: false });
  // Coarse availability remains compatible for callers without an order size.
  assert.equal((await get()).json().can_buy, true);
});

test('buy funding includes venue fees and published credit, and requires fresh readable balances', async (t) => {
  const { state, venue, get } = await fixture(t);
  state.config.default_fee_pct = 1;
  venue('a', [{ Asset: 'IRT', Free: 10 }]);
  assert.equal((await get('1')).json().can_buy, false);
  state.config.providers = [{ code: 'a', credit: { IRT: 0.1 } }];
  assert.equal((await get('1')).json().can_buy, true);
  state.config.providers[0].credit.IRT = 'unlimited';
  assert.equal((await get('100')).json().can_buy, true);
  state.entries.a.updated_at = new Date(Date.now() - 60000).toISOString();
  assert.equal((await get('1')).json().can_buy, false);
  venue('a', [{ Asset: 'IRT', Free: 100 }], 10, { error: 'offline' });
  assert.equal((await get('1')).json().can_buy, false);
  venue('a', [{ Asset: 'IRT', Free: 100 }]);
  state.tickers.a.Timestamp = new Date(Date.now() - 60000).toISOString();
  assert.equal((await get('1')).json().can_buy, false);
});

test('quantity checks reject invalid input and fail closed when bot config is missing', async (t) => {
  const { state, venue, get } = await fixture(t);
  for (const quantity of ['0', '-1', 'NaN', '1e3', '0.000000001'])
    assert.equal((await get(quantity)).statusCode, 400, quantity);
  venue('a', [{ Asset: 'IRT', Free: 100 }]);
  state.config = null;
  assert.equal((await get('1')).statusCode, 503);
});

test('submission rechecks provider funding and never forwards an unfunded order', async (t) => {
  const { app, state, venue } = await fixture(t);
  const post = () => app.inject({ method: 'POST', url: '/orders', payload: { symbol: 'BTC_IRT', side: 'buy', type: 'limit', price: '10', quantity: '1' } });
  venue('a', [{ Asset: 'IRT', Free: 0.01 }]);
  assert.equal((await post()).statusCode, 409);
  assert.equal(state.placed, 0);
  venue('b', [{ Asset: 'IRT', Free: 10 }]);
  assert.equal((await post()).statusCode, 201);
  assert.equal(state.placed, 1);
  state.entries.b.balances[0].Free = 0;
  assert.equal((await post()).statusCode, 409);
  assert.equal(state.placed, 1);
  state.config = null;
  assert.equal((await post()).statusCode, 503);
  assert.equal(state.placed, 1);
});
