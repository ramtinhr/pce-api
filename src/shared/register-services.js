import { BankAccounts } from './services/bankAccounts.js';
import { BotClient } from './infrastructure/bot.js';
import { ExchangeHub } from './infrastructure/exchangeHub.js';
import { PriceReader } from './infrastructure/prices.js';
import { UserService } from './services/users.js';
import { WalletService } from './services/wallets.js';

/** Shared application services and infrastructure lifecycle. */
export function registerSharedServices(
  app,
  { pg, redis, exchange, financialRequests },
) {
  const bot = new BotClient(redis);
  app.decorate('pg', pg);
  app.decorate('redis', redis);
  app.decorate('bot', bot);
  app.decorate('prices', new PriceReader(redis, () => bot.tradedSymbols()));
  app.decorate('exchange', exchange);
  app.decorate('financialRequests', financialRequests);
  financialRequests.log ??= app.log;
  const eventWrites = new Set();
  const recordFinancialEvent = (event) => {
    const write = financialRequests
      .recordEvent(event)
      .catch((err) =>
        app.log.error({ err }, 'could not persist exchange command outcome'),
      );
    eventWrites.add(write);
    void write.finally(() => eventWrites.delete(write));
  };
  exchange.on('event', recordFinancialEvent);
  app.addHook('onClose', async () => {
    exchange.off('event', recordFinancialEvent);
    await Promise.allSettled([...eventWrites]);
  });
  // Exchange customers and their wallets (shared/services/users.js, shared/services/wallets.js).
  app.decorate('users', new UserService(pg));
  app.decorate('wallets', new WalletService(pg));
  app.decorate('bankAccounts', new BankAccounts(pg));
  const hub = new ExchangeHub({ exchange, pg, log: app.log });
  app.decorate('exchangeHub', hub);
  app.addHook('onClose', async () => hub.close());

  return { bot };
}
