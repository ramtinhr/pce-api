export default async function walletRoutes(app, { wallets, requireCustomer }) {
  app.get('/wallet', { preHandler: requireCustomer }, (request) =>
    wallets.balances(request.customer.id),
  );
  app.get('/wallet/entries', { preHandler: requireCustomer }, (request) =>
    wallets.entries(request.customer.id, request.query),
  );
}
