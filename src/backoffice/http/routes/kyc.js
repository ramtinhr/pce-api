import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { Kyc } from '../../../shared/services/kyc.js';

export default async function kycRoutes(app) {
  const kyc = new Kyc(app.pg);
  app.get('/kyc/reviews', async (req, reply) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return reply.code(400).send({ error: 'invalid offset' });
    return kyc.queue(offset);
  });
  app.get('/kyc/reviews/:id/document', async (req, reply) => {
    if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid review ID' });
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-site');
    return reply.type('image/jpeg').send(await kyc.document(req.params.id));
  });
  app.post('/kyc/reviews/:id/decision', { bodyLimit: 4096 }, async (req, reply) => {
    if (req.headers['x-marketbot-intent'] !== 'kyc-review')
      return reply.code(403).send({ error: 'KYC review intent required' });
    if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid review ID' });
    return { review: await kyc.decide(req.params.id, req.body, `admin:${req.admin.username}`) };
  });
}
