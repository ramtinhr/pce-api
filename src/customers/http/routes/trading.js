import { isSymbol } from "../../../shared/services/trading.js";
import { httpError } from "../../domain/errors.js";

// Identity always comes from the customer session, never the request body.
export default async function tradingRoutes(
  app,
  { requireCustomer, trading, auction, hub, auth, market },
) {
  const guard = { preHandler: requireCustomer };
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
  app.get("/orders", guard, async (req) => ({
    orders: await trading.orders(req.customer.id, options(req.query)),
  }));
  app.get("/trades", guard, async (req) => ({
    trades: await trading.myTrades(req.customer.id, options(req.query)),
  }));
  app.post("/orders", guard, async (req, reply) =>
    reply.code(201).send(await trading.place(req.customer.id, req.body)),
  );
  app.post("/orders/:id/cancel", guard, (req) =>
    trading.cancel(req.customer.id, req.params.id),
  );
  app.get("/auction/orders", guard, async (req) => ({
    orders: await auction.orders(req.customer.id, options(req.query)),
  }));
  app.post("/auction/orders", guard, async (req, reply) =>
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
  app.post("/auction/offers/:id/take", guard, async (req, reply) =>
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
