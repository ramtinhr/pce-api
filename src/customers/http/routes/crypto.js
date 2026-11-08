export default async function cryptoRoutes(app, { requireCustomer }) {
  const guard = { preHandler: requireCustomer };
  app.get('/crypto/assets',guard,() => app.cryptoFunding.assets());
  app.post('/crypto/deposit-address',guard,req => app.cryptoFunding.address(req.customer.id,req.body));
  app.get('/crypto/deposits',guard,req => app.cryptoFunding.deposits(req.customer.id));
  app.post('/crypto/deposits',guard,req => app.cryptoFunding.deposit(req.customer.id,req.body,req.headers['idempotency-key']));
  app.get('/crypto/withdrawals',guard,req => app.cryptoFunding.withdrawals(req.customer.id,req.query));
  app.post('/crypto/withdrawals',guard,req => app.cryptoFunding.withdraw(req.customer.id,req.body,req.headers['idempotency-key']));
  app.post('/crypto/withdrawals/:id/cancel',guard,req => app.cryptoFunding.cancel(req.customer.id,req.params.id,req.headers['idempotency-key']));
}
