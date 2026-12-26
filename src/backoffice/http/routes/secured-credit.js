import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { SecuredCreditRequests } from '../../../shared/services/securedCredit.js';

export default async function securedCreditRoutes(app) {
  const requests = new SecuredCreditRequests(app.pg);
  app.get('/secured-credit/requests', async (req, reply) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return reply.code(400).send({ error: 'invalid request offset' });
    return requests.list(null, offset);
  });

  app.get('/users/:id/secured-credit/wallets', async (req, reply) => {
    if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid user ID' });
    reply.header('Cache-Control', 'private, no-store');
    await app.users.get(req.params.id);
    return requests.balances(req.params.id, { includeRequest: true });
  });

  for (const action of ['approve', 'close']) {
    app.post(`/secured-credit/requests/:id/${action}`, async (req, reply) => {
      if (req.headers['x-marketbot-intent'] !== 'secured-credit')
        return reply.code(403).send({ error: 'x-marketbot-intent must be secured-credit' });
      if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid request ID' });
      const actor = `admin:${req.admin.username}`;
      const request = await requests[action](req.params.id, actor);
      return { request };
    });
  }
}
