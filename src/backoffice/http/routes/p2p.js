import { httpError } from '../../../shared/domain/errors.js';
import { isUUID } from '../../../shared/infrastructure/exchange.js';

export default async function p2pRoutes(app) {
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); });
  app.get('/p2p/payments', async req => {
    const status = req.query.status || 'admin_review';
    if (!['admin_review','awaiting_confirmation','settled','rejected'].includes(status)) throw httpError(400,'invalid status');
    // Include overdue confirmations immediately, even if the miniapp worker is offline.
    const { rows } = await app.pg.query(`SELECT *,amount::text,updated_at::text AS revision,
      CASE WHEN status='awaiting_confirmation' AND confirmation_due_at<=now() THEN 'admin_review' ELSE status END AS status
      FROM public.miniapp_p2p_payments WHERE status=$1 OR
      ($1='admin_review' AND status='awaiting_confirmation' AND confirmation_due_at<=now())
      ORDER BY created_at DESC LIMIT 100`, [status]);
    return { payments: rows };
  });
  app.post('/p2p/payments/:id/review', async (req, reply) => {
    if (req.headers['x-marketbot-intent'] !== 'p2p-review') return reply.code(403).send({error:'missing p2p-review intent header'});
    const { decision, reason, revision } = req.body ?? {};
    if (!isUUID(req.params.id) || !['settled','rejected'].includes(decision) || typeof reason !== 'string' || !reason.trim() || reason.length>1000 || typeof revision !== 'string') {
      throw httpError(400,'decision, reason, and revision are required');
    }
    const c = await app.pg.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT pg_advisory_xact_lock(hashtext('miniapp_rial'))");
      const p = (await c.query('SELECT *,updated_at::text AS revision,confirmation_due_at<=clock_timestamp() AS overdue FROM public.miniapp_p2p_payments WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
      if (!p) throw httpError(404,'payment not found');
      if (p.revision !== revision) throw httpError(409,'payment changed; refresh before review');
      if (p.status !== 'admin_review' && !(p.status === 'awaiting_confirmation' && p.overdue)) throw httpError(409,'payment is not eligible for admin review');
      await c.query('SELECT public.miniapp_p2p_resolve($1,$2,$3,$4)',[p.id,decision,`admin:${req.admin.username}`,reason.trim()]);
      await c.query('COMMIT');
      req.log.info({payment:p.id,decision,by:req.admin.username},'P2P reviewed');
      return {ok:true};
    } catch(e) { await c.query('ROLLBACK'); throw e; }
    finally { c.release(); }
  });
}
