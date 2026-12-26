import { requireAccess } from '../../../shared/services/accountPolicy.js';
import { customerTradingFees } from "../../../shared/services/tradingFees.js";
import { CANDLE_INTERVALS, marketCandles } from "../../../shared/services/marketCandles.js";
import { pairAvailability } from "../../services/pairAvailability.js";
import { asciiAmount, isSymbol } from "../../../shared/services/trading.js";
import { httpError } from "../../domain/errors.js";

// Identity always comes from the customer session, never the request body.
export default async function tradingRoutes(
  app,
  { requireCustomer, trading, auction, hub, auth, market },
) {
  const tradeGuard = {
    preHandler: [requireCustomer, async (req) => requireAccess(app.pg, req.customer.id, 'trade')],
  };
  const guard = { preHandler: requireCustomer };
  // One shared read per active pair and interval, including concurrent requests.
  const history = new Map();
  app.get("/trade/candles", guard, async (request, reply) => {
    const { symbol, interval = "15m" } = request.query;
    if (typeof symbol !== "string" || !isSymbol(symbol) || !app.exchange.symbols().includes(symbol))
      throw httpError(400, "invalid_symbol", "unknown trading pair");
    if (typeof interval !== "string" || !Object.hasOwn(CANDLE_INTERVALS, interval))
      throw httpError(400, "invalid_interval", "unknown candle interval");
    reply.header("Cache-Control", "private, no-store");
    const key = symbol + ":" + interval;
    if (!history.has(key)) {
      const result = marketCandles(app, symbol, interval, 500);
      history.set(key, result);
      result.then(
        () => setTimeout(() => history.delete(key), 30000).unref(),
        () => history.delete(key),
      );
    }
    return history.get(key);
  });
  app.get("/trade/pairs", guard, async (request, reply) => {
    const { symbol, quantity } = request.query;
    if (typeof symbol !== "string" || !isSymbol(symbol))
      throw httpError(400, "invalid_symbol", "invalid trading pair");
    if (quantity !== undefined && (typeof quantity !== "string" || !asciiAmount(quantity)))
      throw httpError(400, "invalid_quantity", "invalid order quantity");
    reply.header("Cache-Control", "private, no-store");
    try {
      return await pairAvailability(app, symbol, quantity === undefined ? undefined : asciiAmount(quantity));
    } catch (err) {
      request.log.error({ err, symbol }, "provider availability unavailable");
      throw httpError(503, "availability_unavailable", "pair availability unavailable");
    }
  });
  const options = (query) => {
    if (query.symbol && !isSymbol(query.symbol))
      throw httpError(400, "invalid_symbol", "unknown symbol");
    if (query.scope && !["open", "history", "all"].includes(query.scope))
      throw httpError(400, "invalid_scope", "unknown scope");
    return { symbol: query.symbol || null, scope: query.scope || "open" };
  };
  const validateOrigin = async (request) => {
    // The browser's HttpOnly customer cookie is forwarded by the same-origin proxy.
    const origin = request.headers.origin;
    const expected = process.env.CUSTOMER_WEB_ORIGIN;
    let validOrigin = true;
    if (origin) {
      try {
        const parsed = new URL(origin);
        validOrigin = ['http:', 'https:'].includes(parsed.protocol) &&
          parsed.origin === origin &&
          (expected ? origin === expected : parsed.host === request.headers.host);
      } catch {
        validOrigin = false;
      }
    }
    if (!validOrigin) {
      throw httpError(403, "invalid_origin", "invalid WebSocket origin");
    }
  };
  app.get("/market/ws", { websocket: true, preValidation: validateOrigin }, (socket, request) => {
    const token = /(?:^|;\s*)marketbot_customer_session=([^;]+)/.exec(
      request.headers.cookie || "",
    )?.[1];
    const client = { socket, symbol: null, userId: null };
    const authenticated = auth
      .authenticate(token)
      .then((user) => {
        client.userId = user?.id || null;
      })
      .catch(() => {});
    hub.add(client);
    const ping = setInterval(() => socket.ping(), 30000);
    ping.unref();
    socket.on("close", () => {
      clearInterval(ping);
      hub.remove(client);
    });
    socket.on("message", async (raw) => {
      try {
        const message = JSON.parse(String(raw));
        if (message.type !== "subscribe" || !isSymbol(message.symbol)) return;
        await authenticated;
        if (!client.userId) {
          socket.close(1008, "unauthorized");
          return;
        }
        if (client.snapshotBuffer) return;
        const symbol = message.symbol;
        client.symbol = symbol;
        // Queue deltas during async reads, then deliver them after the snapshot.
        client.snapshotBuffer = [];
        const depth = trading.depth(symbol);
        const [summary, trades, book, offers, auctionTrades] =
          await Promise.all([
            trading.summary(symbol),
            market.recentTrades(symbol),
            auction.book(symbol),
            auction.offers(symbol),
            auction.trades(symbol),
          ]);
        const queued = client.snapshotBuffer;
        client.snapshotBuffer = null;
        hub.send(client, {
          type: "snapshot",
          symbol,
          market: { symbol, depth, summary, trades },
          auction: { symbol, book, offers, trades: auctionTrades },
        });
        for (const message of queued) hub.send(client, message);
        hub.refreshBalances(client.userId, 0);
      } catch (err) {
        client.snapshotBuffer = null;
        request.log.warn({ err }, "customer socket message failed");
        socket.close(1011, "snapshot unavailable");
      }
    });
  });
  app.get("/trade/fees", guard, async (req, reply) => {
    const fees = await customerTradingFees(app.pg, req.customer.id);
    if (!fees) throw httpError(404, "not_found", "trading fee profile not found");
    reply.header("Cache-Control", "private, no-store");
    return fees;
  });
  app.get("/orders", guard, async (req) => ({
    orders: await trading.orders(req.customer.id, options(req.query)),
  }));
  app.get("/trades", guard, async (req) => ({
    trades: await trading.myTrades(req.customer.id, options(req.query)),
  }));
  app.post("/orders", tradeGuard, async (req, reply) => {
    const order = trading.normalize(req.body);
    let availability;
    try {
      availability = await pairAvailability(app, order.symbol, order.quantity);
    } catch (err) {
      req.log.error({ err, symbol: order.symbol }, "provider funding check failed");
      throw httpError(503, "availability_unavailable", "provider funding cannot be verified");
    }
    if (!availability[order.side === "buy" ? "can_buy" : "can_sell"])
      throw httpError(409, "insufficient_provider_balance", "providers cannot fund this order quantity");
    return reply.code(201).send(await trading.place(req.customer.id, req.body));
  });
  app.post("/orders/:id/cancel", guard, (req) =>
    trading.cancel(req.customer.id, req.params.id),
  );
  app.get("/auction/orders", guard, async (req) => ({
    orders: await auction.orders(req.customer.id, options(req.query)),
  }));
  app.post("/auction/orders", tradeGuard, async (req, reply) =>
    reply.code(201).send(
      await auction.place(req.customer.id, req.body, {
        actor: `customer:${req.customer.id}`,
      }),
    ),
  );
  app.post("/auction/orders/cancel-all", guard, (req) =>
    auction.cancelAll(req.customer.id, options(req.body || {}), {
      actor: `customer:${req.customer.id}`,
    }),
  );
  app.post("/auction/orders/:id/cancel", guard, (req) =>
    auction.cancel(req.customer.id, req.params.id, {
      actor: `customer:${req.customer.id}`,
    }),
  );
  app.post("/auction/offers/:id/take", tradeGuard, async (req, reply) =>
    reply.code(201).send(
      await auction.take(req.customer.id, req.params.id, req.body, {
        actor: `customer:${req.customer.id}`,
      }),
    ),
  );
  app.get("/auction/:symbol", async (req) => {
    const { symbol } = req.params;
    if (!isSymbol(symbol)) throw httpError(404, "not_found", "unknown symbol");
    const [book, offers, trades] = await Promise.all([
      auction.book(symbol),
      auction.offers(symbol),
      auction.trades(symbol),
    ]);
    return { symbol, book, offers, trades };
  });
}
