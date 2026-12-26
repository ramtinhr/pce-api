import { policyAssets, accountPolicy } from '../../../shared/services/accountPolicy.js';
import { isUUID } from '../../../shared/infrastructure/exchange.js';

const limits = ['per_transaction', 'daily', 'monthly'];
function validLimit(value, asset) {
  if (value === null) return true;
  return typeof value === 'string' && /^[0-9]{1,18}(?:\.[0-9]{1,18})?$/.test(value) &&
    /[1-9]/.test(value) && (asset !== 'IRT' || !value.includes('.'));
}

export default async function policyRoutes(app) {
  app.get('/account-policy', async () => {
    const { rows } = await app.pg.query(
      `SELECT scope,tier,operation,asset,enabled,trim_scale(per_transaction) AS per_transaction,
       trim_scale(daily) AS daily,trim_scale(monthly) AS monthly,fee_bps,updated_by,updated_at
       FROM public.marketbot_account_rules ORDER BY scope,tier,operation,asset`,
    );
    return { rules: rows, assets: policyAssets };
  });

  app.get('/users/:id/account-policy', async (req, reply) => {
    if (!isUUID(req.params.id)) return reply.code(400).send({ error: 'invalid user' });
    return accountPolicy(app.pg, req.params.id);
  });

  app.put('/account-policy', { bodyLimit: 4096 }, async (req, reply) => {
    if (req.headers['x-marketbot-intent'] !== 'account-policy')
      return reply.code(403).send({ error: 'account policy intent required' });
    const body = req.body ?? {};
    const { scope, tier, operation, asset, enabled, fee_bps } = body;
    const funding = ['deposit','withdrawal'].includes(operation);
    const validOperation = funding ? policyAssets.includes(asset) : ['credit','trade'].includes(operation) && asset === '*';
    if (!validOperation || typeof enabled !== 'boolean' || typeof tier !== 'string' ||
        !['kyc','vip'].includes(scope) || (scope === 'kyc' && !/^[0-3]$/.test(tier)) ||
        !limits.every(key => funding ? validLimit(body[key], asset) : body[key] === null) ||
        (fee_bps !== null && (scope !== 'vip' || !funding || !Number.isInteger(fee_bps) || fee_bps < 0 || fee_bps >= 10000)))
      return reply.code(400).send({ error: 'invalid policy fields' });
    const { rows } = await app.pg.query(
      `INSERT INTO public.marketbot_account_rules(scope,tier,operation,asset,enabled,per_transaction,daily,monthly,fee_bps,updated_by)
       SELECT $1,$2,$3,$4,$5::boolean,$6::numeric,$7::numeric,$8::numeric,$9::integer,$10
       WHERE $1='kyc' OR EXISTS (SELECT 1 FROM public.marketbot_fee_groups WHERE code=$2)
       ON CONFLICT(scope,tier,operation,asset) DO UPDATE SET enabled=excluded.enabled,
       per_transaction=excluded.per_transaction,daily=excluded.daily,monthly=excluded.monthly,
       fee_bps=excluded.fee_bps,updated_by=excluded.updated_by,updated_at=now() RETURNING *`,
      [scope,tier,operation,asset,enabled,body.per_transaction,body.daily,body.monthly,fee_bps,req.admin.username],
    );
    if (!rows.length) return reply.code(404).send({ error: 'unknown VIP group' });
    return { rule: rows[0] };
  });
}
