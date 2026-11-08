export default async function marketRoutes(app, { market, exchange, trading }) {
  app.get("/market/symbols", () => ({ symbols: exchange.symbols() }));
  app.get("/market/:symbol", async (request, reply) => {
    const { symbol } = request.params;
    if (!/^[A-Z0-9]{2,15}_IRT$/.test(symbol))
      return reply.code(400).send({ code: "bad_request" });
    return {
      symbol,
      depth: exchange.depth(symbol),
      summary: await trading.summary(symbol),
      trades: await market.recentTrades(symbol),
    };
  });
}
