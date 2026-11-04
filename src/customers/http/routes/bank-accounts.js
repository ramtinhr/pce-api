export default async function bankAccountRoutes(app, { requireCustomer }) {
  app.get('/bank-accounts', { preHandler: requireCustomer }, async (req) => ({
    accounts: await app.bankAccounts.list(req.customer.id),
  }));
  app.post(
    '/bank-accounts',
    { preHandler: requireCustomer },
    async (req, reply) =>
      reply.code(201).send({
        account: await app.bankAccounts.add(req.customer.id, req.body),
      }),
  );
  app.delete(
    '/bank-accounts/:id',
    { preHandler: requireCustomer },
    async (req, reply) => {
      await app.bankAccounts.remove(req.customer.id, req.params.id);
      return reply.code(204).send();
    },
  );
}
