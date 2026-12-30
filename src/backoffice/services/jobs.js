import { httpError } from '../../shared/domain/errors.js';
import { isUUID } from '../../shared/infrastructure/exchange.js';

// Explicit projection only. Neither provider payloads nor custody intents leave the worker.
const view = `SELECT id,reference,kind,CASE WHEN kind IN ('cleanup','ledger_audit') THEN 'maintenance'
 WHEN kind IN ('payment','credit','withdrawal') THEN 'finance' ELSE 'sms' END AS queue,
 state,attempts,max_attempts,created_at,updated_at,run_at,expires_at,provider,error_code
 FROM public.api_jobs
 UNION ALL SELECT withdrawal_id,withdrawal_id,'crypto_payout','crypto',
 CASE WHEN state='confirmed' THEN 'completed' WHEN state='attention' THEN 'failed'
 WHEN lease_until>now() THEN 'active' WHEN attempts>0 THEN 'retrying' ELSE 'waiting' END,
 attempts,NULL,created_at,updated_at,next_attempt_at,NULL,NULL,
 CASE WHEN last_error IS NOT NULL THEN 'payout_'||state END FROM public.marketbot_crypto_payouts`;

export async function overview(pg, { state = '', queue = '', q = '', offset = 0 }) {
  if (
    typeof q !== 'string' ||
    !/^[a-f0-9-]{0,36}$/i.test(q) ||
    !Number.isSafeInteger(+offset) ||
    +offset < 0 ||
    +offset > 100000
  )
    throw httpError(400, 'invalid job search');
  const rows = (sql, args) => pg.query(sql, args).then((r) => r.rows);
  const [list, summary, history, providers, workers] = await Promise.all([
    rows(
      `SELECT * FROM (${view}) j WHERE ($1='' OR state=$1) AND ($2='' OR queue=$2)
   AND ($3='' OR id::text LIKE $3||'%' OR reference::text LIKE $3||'%')
   ORDER BY updated_at DESC,id LIMIT 26 OFFSET $4`,
      [state, queue, q.toLowerCase(), +offset],
    ),
    rows(`SELECT queue,state,count(*)::int AS count FROM (${view}) j
    WHERE state NOT IN ('completed','cancelled','expired') OR updated_at>now()-interval '24 hours'
    GROUP BY queue,state`),
    rows(`SELECT date_trunc('hour',updated_at) AS hour,
   count(*) FILTER(WHERE state='completed')::int AS completed,
   count(*) FILTER(WHERE state='failed')::int AS failed FROM (${view}) j
   WHERE updated_at>=date_trunc('hour',now())-interval '23 hours' GROUP BY 1 ORDER BY 1`),
    rows(`SELECT provider,count(*) FILTER(WHERE state='completed')::int AS accepted,
     count(*) FILTER(WHERE state IN ('failed','retrying'))::int AS failures FROM public.api_job_events
     WHERE provider IS NOT NULL AND at>now()-interval '24 hours' GROUP BY provider ORDER BY provider`),
    rows(
      "SELECT count(*) FILTER(WHERE seen_at>now()-interval '15 seconds')::int AS online,max(seen_at) AS last_seen,now() AS time FROM public.api_job_workers",
    ),
  ]);
  return {
    jobs: list.slice(0, 25),
    more: list.length > 25,
    summary,
    history,
    providers,
    workers: workers[0],
  };
}
export async function trace(pg, id) {
  if (!isUUID(id)) throw httpError(400, 'invalid job id');
  const events = (
    await pg.query(
      `SELECT at,state,attempt,actor,error_code,provider FROM public.api_job_events
    WHERE job_id=$1 ORDER BY at DESC LIMIT 100`,
      [id],
    )
  ).rows;
  if (events.length) return { events };
  const payout = (
    await pg.query(
      `SELECT at,state,attempt FROM public.api_payout_events WHERE job_id=$1 ORDER BY at DESC LIMIT 100`,
      [id],
    )
  ).rows;
  if (!payout.length) throw httpError(404, 'job not found');
  return { events: payout };
}
