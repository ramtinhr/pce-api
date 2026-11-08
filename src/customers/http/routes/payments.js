export default async function paymentRoutes(app, { requireCustomer }) {
  const guard = { preHandler: requireCustomer };
  app.get('/payments/config', guard, () => app.payments.config());
  app.get('/payments', guard, (req) => app.payments.list(req.customer.id));
  app.post('/payments', guard, (req) =>
    app.payments.create(
      req.customer.id,
      req.body,
      req.headers['idempotency-key'],
    ),
  );
  app.get('/payments/:id', guard, (req) =>
    app.payments.get(req.customer.id, req.params.id),
  );
  app.post('/payments/:id/confirm', guard, (req) =>
    app.payments.confirm(req.customer.id, req.params.id),
  );
}
