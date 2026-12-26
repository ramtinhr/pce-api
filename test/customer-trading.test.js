import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { buildApp } from "../src/app.js";
import { exchangeDb } from "./pglite.js";

const buyer = "11111111-1111-4111-8111-111111111111";
const seller = "22222222-2222-4222-8222-222222222222";
test('market WebSocket rejects spoofed forwarded hosts and malformed origins', async t => {
  const app = await buildApp({ pg: {}, redis: {}, logger: false,
    customerAuth: { authenticate: async () => null } });
  t.after(() => app.close());
  for (const origin of ['https://evil.example', 'null', 'not-a-url', 'file://localhost']) {
    const response = await app.inject({url:'/v1/market/ws',
      headers: { host: 'localhost', origin, 'x-forwarded-host': 'evil.example' }});
    assert.equal(response.statusCode, 403, response.body);
  }
  const original = process.env.CUSTOMER_WEB_ORIGIN;
  t.after(() => {
    if (original === undefined) delete process.env.CUSTOMER_WEB_ORIGIN;
    else process.env.CUSTOMER_WEB_ORIGIN = original;
  });
  process.env.CUSTOMER_WEB_ORIGIN = 'https://customer.example';
  const response = await app.inject({ url:'/v1/market/ws',
    headers:{ host:'customer.example', origin:'http://customer.example' } });
  assert.equal(response.statusCode,403);
});
test("customer orders use engine bridge and session identity; auction shares funds and settles exactly", async () => {
  const pg = await exchangeDb();
  const exchange = Object.assign(new EventEmitter(), {
    symbols: () => ["USDT_IRT"],
    depth: () => ({
      symbol: "USDT_IRT",
      bids: [],
      asks: [{ price: "100", quantity: "10" }],
    }),
    status: () => ({ connected: true }),
    async place(order) {
      assert.equal(order.user_id, buyer);
      assert.equal(order.price, "100");
      return { orders: [{ ...order, id: buyer, status: "open" }], trades: [] };
    },
  });
  await pg.query(
    `INSERT INTO exchange.users (kyc_level,id,username,display_name) VALUES (2,$1,'buyer','Buyer'),(2,$2,'seller','Seller')`,
    [buyer, seller],
  );
  await pg.query(
    `INSERT INTO exchange.wallets (user_id,asset,available) VALUES ($1,'IRT',1000),($2,'USDT',10)`,
    [buyer, seller],
  );
  const app = await buildApp({
    pg,
    redis: {
      async get(key) {
        if (key === 'marketbot:bot:config')
          return JSON.stringify({ default_fee_pct: 0, providers: [] });
        if (key === 'marketbot:prices:USDT_IRT')
          return JSON.stringify({ tickers: { fixture: {
            BestAsk: 100, BestBid: 100, Timestamp: new Date().toISOString(),
          } } });
        return null;
      },
      async mget(keys) {
        return keys.map(() => JSON.stringify({
          provider: 'fixture', updated_at: new Date().toISOString(),
          balances: [{ Asset: 'IRT', Free: 1000 }, { Asset: 'USDT', Free: 10 }],
        }));
      },
    },
    exchange,
    logger: false,
    customerAuth: {
      authenticate: async (token) =>
        token === "buyer"
          ? { id: buyer }
          : token === "seller"
            ? { id: seller }
            : null,
    },
  });
  const request = (method, url, token, payload) =>
    app.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload ? { payload } : {}),
    });
  try {
    assert.equal((await request("GET", "/v1/orders")).statusCode, 401);
    assert.equal((await request("GET", "/v1/auction/orders")).statusCode, 401);
    assert.equal(
      (await request("GET", "/v1/orders?scope=all", "buyer")).statusCode,
      200,
    );
    const placed = await request("POST", "/v1/orders", "buyer", {
      symbol: "USDT_IRT",
      side: "buy",
      type: "limit",
      price: "100",
      quantity: "1",
      user_id: seller,
    });
    assert.equal(placed.statusCode, 201, placed.body);
    let res = await request("POST", "/v1/auction/orders", "seller", {
      symbol: "USDT_IRT",
      side: "sell",
      price: "100",
      quantity: "3",
    });
    assert.equal(res.statusCode, 201, res.body);
    const offer = res.json().order;
    const book = await request("GET", "/v1/auction/USDT_IRT");
    assert.equal(book.statusCode, 200, book.body);
    assert.equal(book.json().offers[0].remaining, "3");
    res = await request(
      "POST",
      `/v1/auction/orders/${offer.id}/cancel`,
      "buyer",
    );
    assert.equal(res.statusCode, 404, res.body);
    res = await request(
      "POST",
      `/v1/auction/offers/${offer.id}/take`,
      "buyer",
      { quantity: "2" },
    );
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().trades.length, 1);
    const balances = (
      await pg.query(
        "SELECT user_id,asset,available::text,frozen::text FROM exchange.wallets",
      )
    ).rows;
    assert.equal(
      Number(
        balances.find((b) => b.user_id === buyer && b.asset === "IRT")
          .available,
      ),
      800,
    );
    assert.equal(
      Number(
        balances.find((b) => b.user_id === buyer && b.asset === "USDT")
          .available,
      ),
      1.995,
    );
    res = await request("POST", "/v1/auction/orders/cancel-all", "seller", {});
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(
      Number(
        (
          await pg.query(
            "SELECT frozen FROM exchange.wallets WHERE user_id=$1 AND asset='USDT'",
            [seller],
          )
        ).rows[0].frozen,
      ),
      0,
    );
    const socket = await app.injectWS("/v1/market/ws", {
      headers: { cookie: "marketbot_customer_session=buyer" },
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("customer socket timed out")),
        3000,
      );
      socket.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "snapshot") {
          assert.equal(msg.symbol, "USDT_IRT");
          assert.equal(msg.market.depth.symbol, "USDT_IRT");
          assert.ok(Array.isArray(msg.market.trades));
          assert.ok(Array.isArray(msg.auction.book.bids));
          assert.ok(Array.isArray(msg.auction.offers));
          assert.ok(Array.isArray(msg.auction.trades));
          exchange.emit("event", {
            symbol: "USDT_IRT",
            orders: [
              { id: buyer, user_id: buyer },
              { id: seller, user_id: seller },
            ],
            trades: [],
          });
        }
        if (msg.type === "user") {
          try {
            assert.deepEqual(
              msg.orders.map((o) => o.id),
              [buyer],
            );
            clearTimeout(timeout);
            resolve();
          } catch (err) {
            clearTimeout(timeout);
            reject(err);
          }
        }
      });
      socket.send(JSON.stringify({ type: "subscribe", symbol: "USDT_IRT" }));
    });
    socket.terminate();
  } finally {
    await app.close();
    await pg.end();
  }
});
