import { SecuredCreditRequests } from '../../../shared/services/securedCredit.js';

export default async function walletRoutes(app, { wallets, requireCustomer }) {
  const securedCredit = new SecuredCreditRequests(app.pg);
  app.get('/wallet', { preHandler: requireCustomer }, async (request) => {
    const userId = request.customer.id;
    const balances = await wallets.balances(userId);
    return { ...balances, secured_credit: await securedCredit.balances(userId) };
  });
  app.get('/wallet/entries', { preHandler: requireCustomer }, (request) =>
    wallets.entries(request.customer.id, request.query),
  );
}
