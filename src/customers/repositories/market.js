export class CustomerMarketRepository {
  constructor(pg) {
    this.pg = pg;
  }
  async recentTrades(symbol) {
    const { rows } = await this.pg.query(
      'SELECT id,symbol,price::text,quantity::text,taker_side,executed_at FROM exchange.trades WHERE symbol=$1 ORDER BY executed_at DESC LIMIT 50',
      [symbol],
    );
    return rows;
  }
}
