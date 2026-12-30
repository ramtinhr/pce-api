import { Withdrawals } from '../../services/withdrawals.js';
import { NO_CACHE } from '../../../shared/utils/format.js';

export default async function withdrawalRoutes(app) {
  const withdrawals = new Withdrawals(app.pg,app.jobs);
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', NO_CACHE); });
  app.get('/withdrawals', req => withdrawals.list(req.query));
  for (const action of ['edit', 'approve', 'reject', 'paid']) {
    app.route({ method: action === 'edit' ? 'PATCH' : 'POST', url: action === 'edit' ? '/withdrawals/:id' : `/withdrawals/:id/${action}`,
      handler: async (req, reply) => {
        if (req.headers['x-marketbot-intent'] !== 'withdrawal-review') return reply.code(403).send({ error: 'missing withdrawal-review intent header' });
        const withdrawal = await withdrawals.review(req.params.id, action, req.body, `admin:${req.admin.username}`, req.headers['idempotency-key']);
        req.log.info({ withdrawal: withdrawal.id, action, by: req.admin.username }, 'withdrawal reviewed');
        if(withdrawal.job_id) reply.code(202);
        return { withdrawal };
      } });
  }
}
