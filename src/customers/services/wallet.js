/** Customer projection over shared financial services; never accepts a caller-supplied user ID. */
export class CustomerWalletService {
  constructor({ wallets, exchange }) {
    Object.assign(this, { wallets, exchange });
  }
  async balances(userId) {
    const balances = await this.wallets.list(userId);
    const symbols = this.exchange.symbols();
    const prices = {};
    for (const symbol of symbols) {
      const bid = this.exchange.depth(symbol)?.bids?.[0];
      if (bid) prices[symbol.split('_')[0]] = Number(bid.price);
    }
    return {
      balances,
      assets: [
        ...new Set([
          'IRT',
          ...balances.map((b) => b.asset),
          ...symbols.map((s) => s.split('_')[0]),
        ]),
      ],
      prices,
    };
  }
  entries(userId, query) {
    return this.wallets.entries(userId, {
      asset: query.asset,
      before: query.before,
      limit: 30,
    });
  }
}
