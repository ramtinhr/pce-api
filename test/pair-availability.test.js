import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import tradingRoutes from "../src/customers/http/routes/trading.js";

test("customer pair availability only uses funded venues quoting the requested symbol", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 60000).toISOString();
  const ticker = { Timestamp: now, BestAsk: 20, BestBid: 19 };
  const entry = (provider, balances, extra = {}) =>
    JSON.stringify({ provider, updated_at: now, balances, ...extra });
  const btc = { Asset: "BTC", Free: 1 };
  let rows = [entry("a", [btc]), null];
  app.decorate("prices", {
    get: async (symbol) => {
      assert.equal(symbol, "BTC_IRT");
      return { a: ticker, b: ticker, stale: { ...ticker, Timestamp: old } };
    },
  });
  app.decorate("redis", {
    mget: async (keys) => {
      assert.deepEqual(keys, ["marketbot:balances:a", "marketbot:balances:b"]);
      if (!rows) throw new Error("offline");
      return rows;
    },
  });
  await app.register(tradingRoutes, {
    requireCustomer: async (req, reply) => {
      if (!req.headers.authorization) return reply.code(401).send({});
    },
  });
  const url = "/trade/pairs?symbol=BTC_IRT";
  const get = (path = url) =>
    app.inject({ url: path, headers: { authorization: "test" } });
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await get("/trade/pairs?symbol=bad")).statusCode, 400);
  const check = async (can_buy, can_sell) =>
    assert.deepEqual((await get()).json(), {
      symbol: "BTC_IRT",
      can_buy,
      can_sell,
    });
  await check(false, true);
  rows = [entry("a", [{ Asset: "IRR", Free: 100 }]), entry("b", [btc])];
  await check(true, true);
  rows[1] = entry("b", [btc], { error: "unavailable" });
  await check(true, false);
  rows = [
    entry("a", [
      { Asset: "ETH", Free: 1 },
      { Asset: "BTC", Locked: 3, Free: 0 },
    ]),
    entry("b", [btc], { updated_at: old }),
  ];
  await check(false, false);
  rows = ["invalid", null];
  await check(false, false);
  rows = [
    entry("a", [null, { Asset: "BTC", Free: true }]),
    entry("b", [{ Asset: "TMN", Free: 10 }]),
  ];
  await check(true, false);
  ticker.BestAsk = 0;
  await check(false, false);
  rows = [entry("a", [btc]), null];
  await check(false, true);
  rows = null;
  assert.equal((await get()).statusCode, 503);
});
