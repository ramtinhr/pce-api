import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { httpError } from '../../domain/errors.js';
import { SecuredCreditRequests } from '../../../shared/services/securedCredit.js';

export default async function securedCreditRoutes(app, { requireCustomer }) {
  const requests = new SecuredCreditRequests(app.pg);
  const guard = { preHandler: requireCustomer };

  app.get('/secured-credit/wallets', guard, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return requests.balances(req.customer.id);
  });

  app.get('/secured-credit/requests', guard, (req) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw httpError(400, 'invalid_offset', 'invalid request offset');
    return requests.list(req.customer.id, offset);
  });

  app.post('/secured-credit/requests', { ...guard, bodyLimit: 4096 }, async (req, reply) => {
    const request = await requests.submit(req.customer.id, req.body);
    return reply.code(201).send({ request });
  });

  app.post('/secured-credit/requests/:id/cancel', guard, async (req) => {
    if (!isUUID(req.params.id)) throw httpError(400, 'invalid_request_id', 'invalid credit request ID');
    return { request: await requests.cancel(req.customer.id, req.params.id) };
  });
}
