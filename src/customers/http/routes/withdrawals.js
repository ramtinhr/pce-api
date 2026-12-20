export default async function withdrawalRoutes(app, { withdrawals, requireCustomer }) {
  const guard = { preHandler: requireCustomer };
  app.get('/wallet/withdrawals', guard, req => withdrawals.list(req.customer));
  app.post('/wallet/withdrawals/otp', guard, req => withdrawals.sendCode(req.customer, req.ip, req.body));
  app.post('/wallet/withdrawals', guard, async (req, reply) =>
    reply.code(201).send(await withdrawals.create(req.customer, req.body)));
  app.post('/wallet/withdrawals/:id/cancel', guard, req => withdrawals.cancel(req.customer, req.params.id));
}
