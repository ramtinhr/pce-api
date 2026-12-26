import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import tradingRoutes from "../src/customers/http/routes/trading.js";

test("customer candles show midpoint history without fills and share reads", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let reads = 0;
  app.decorate("exchange", { symbols: () => ["BTC_IRT"] });
  app.decorate("bot", {
    config: async () => ({ ticker_record_interval_s: 10 }),
  });
  app.decorate("pg", {
    query: async (sql, [symbol, step, width, from]) => {
      assert.equal(symbol, "BTC_IRT");
      if (!sql.includes("ticker_snapshots")) return { rows: [] };
      reads++;
      assert.equal(step, 10);
      if (width === 900) assert.equal(from % width, 0);
      return {
        rows: [{ time: from, open: 90, high: 110, low: 80, close: 100 }],
      };
    },
  });
  await app.register(tradingRoutes, {
    requireCustomer: async (req, reply) => {
      if (!req.headers.authorization) return reply.code(401).send({});
    },
  });
  const url = "/trade/candles?symbol=BTC_IRT";
  const get = (path = url) =>
    app.inject({ url: path, headers: { authorization: "test" } });
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await get(url + "&interval=constructor")).statusCode, 400);
  assert.equal((await get("/trade/candles?symbol=ETH_IRT")).statusCode, 400);
  const [a, b] = await Promise.all([get(), get()]);
  assert.equal(a.statusCode, 200);
  assert.deepEqual(a.json(), b.json());
  assert.equal(a.json().candles[0].volume, 0);
  assert.equal(a.json().candles[0].high, 110);
  assert.equal(a.json().bucket_seconds, 900);
  assert.equal(reads, 2);
});
