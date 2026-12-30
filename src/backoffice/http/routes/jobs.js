import { overview, trace } from '../../services/jobs.js';
import { Jobs } from '../../../shared/jobs/store.js';

export default async function jobsRoutes(app) {
  const jobs = app.jobs ?? new Jobs(app.pg);
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('cache-control', 'private, no-store');
  });
  app.get('/jobs', (req) => overview(app.pg, req.query));
  app.get('/jobs/:id', (req) => trace(app.pg, req.params.id));
  app.post('/jobs/:id/retry', async (req, reply) => {
    if (req.headers['x-marketbot-intent'] !== 'retry-job')
      return reply.code(403).send({ error: 'retry intent required' });
    return jobs.retry(req.params.id, req.admin.username);
  });
}
