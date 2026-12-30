import cashRoutes from './http/routes/cash.js';
import { accountPolicy } from "../shared/services/accountPolicy.js";
import { Kyc } from "../shared/services/kyc.js";
import { customerReferrals } from "../shared/services/referrals.js";
import { CustomerHub } from "../shared/infrastructure/customerHub.js";
import tradingRoutes from "./http/routes/trading.js";
import { Trading } from "../shared/services/trading.js";
import { Auction } from "../shared/services/auction.js";
import { Wallets as AuctionWallets } from "../shared/services/auction-wallets.js";
import withdrawalRoutes from "./http/routes/withdrawals.js";
import { CustomerWithdrawals } from "./services/withdrawals.js";
import { WithdrawalOtp } from "./services/withdrawal-otp.js";
import paymentRoutes from "./http/routes/payments.js";
import p2pRoutes from "./http/routes/p2p.js";
import cryptoRoutes from "./http/routes/crypto.js";
import { requireCustomer as customerGuard } from "./http/authentication.js";
import securedCreditRoutes from "./http/routes/secured-credit.js";
import authRoutes from "./http/routes/auth.js";
import walletRoutes from "./http/routes/wallet.js";
import bankAccountRoutes from "./http/routes/bank-accounts.js";
import marketRoutes from "./http/routes/market.js";
import { CustomerWalletService } from "./services/wallet.js";
import { CustomerMarketRepository } from "./repositories/market.js";
// Customer routes are deliberately outside the backoffice session hook.
export default async function customersModule(app, { auth }) {
  app.setErrorHandler((err, req, reply) => {
    if (err.code === 'P2601' || err.code === 'P2602')
      return reply.code(409).send({ code: err.code === 'P2601' ? 'account_limit' : 'insufficient_balance', error: err.message });
    const status = err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "customer API failed");
    return reply.code(status).send({
      code: status === 500 ? "internal" : (err.code ?? "bad_request"),
      error: status === 500 ? "internal error" : err.message,
      ...(err.extra?.retry_after ? { retry_after: err.extra.retry_after } : {}),
    });
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("cache-control", "no-store");
  });
  const requireCustomer = customerGuard(auth);
  app.get("/account-policy", { preHandler: requireCustomer }, (req) => accountPolicy(app.pg, req.customer.id));
  const kyc = new Kyc(app.pg);
  app.get("/kyc", { preHandler: requireCustomer }, (req) => kyc.status(req.customer.id));
  app.post("/kyc/requests", { preHandler: requireCustomer, bodyLimit: 1000000 }, async (req, reply) =>
    reply.code(201).send({ review: await kyc.request(req.customer.id, req.body?.target_level, req.body?.identity_image) }),
  );
  await app.register(authRoutes, { auth, requireCustomer });
  await app.register(cashRoutes, { requireCustomer, auth });
  await app.register(securedCreditRoutes, { requireCustomer });
  app.get('/referrals', { preHandler: requireCustomer }, async (req) => ({
    referrals: await customerReferrals(app.pg, req.customer.id),
  }));
  await app.register(walletRoutes, {
    wallets: new CustomerWalletService({
      wallets: app.wallets,
      exchange: app.exchange,
    }),
    requireCustomer,
  });
  await app.register(withdrawalRoutes, {
    requireCustomer,
    withdrawals: new CustomerWithdrawals({
      pg: app.pg,
      bankAccounts: app.bankAccounts,
      otp: new WithdrawalOtp(app.pg, auth),
    }),
  });
  await app.register(paymentRoutes, { requireCustomer });
  await app.register(cryptoRoutes, { requireCustomer });
  await app.register(p2pRoutes, { requireCustomer });
  await app.register(bankAccountRoutes, { requireCustomer });
  const trading = new Trading({
    pg: app.pg,
    exchange: app.exchange,
    log: app.log,
  });
  const auction = new Auction({
    pg: app.pg,
    wallets: new AuctionWallets(app.pg),
    log: app.log,
  });
  const hub = new CustomerHub({
    trading,
    exchange: app.exchange,
    auction,
    pg: app.pg,
    log: app.log,
  });
  app.addHook("onClose", async () => hub.close());
  const market = new CustomerMarketRepository(app.pg);
  await app.register(tradingRoutes, {
    market,
    requireCustomer,
    trading,
    auction,
    hub,
    auth,
  });
  await app.register(marketRoutes, {
    market,
    exchange: app.exchange,
    trading,
  });
}
