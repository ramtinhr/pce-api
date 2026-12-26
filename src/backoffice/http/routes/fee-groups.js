import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { isFeeBps } from '../../../shared/services/tradingFees.js';

const isGroupCode = (code) => typeof code === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(code);

export default async function feeGroupRoutes(app) {
  app.get('/fee-groups', async () => {
    const { rows } = await app.pg.query(
      'SELECT code, maker_fee_bps, taker_fee_bps FROM public.marketbot_fee_groups ORDER BY code',
    );
    return { fee_groups: rows };
  });

  app.put('/fee-groups/:code', { bodyLimit: 4096 }, async (req, reply) => {
    const { code } = req.params;
    const { maker_fee_bps, taker_fee_bps } = req.body ?? {};
    if (!isGroupCode(code) || !isFeeBps(maker_fee_bps) || !isFeeBps(taker_fee_bps))
      return reply.code(400).send({ error: 'valid group code and integer maker and taker rates from 0 to 10000 required' });

    const { rows: [fee_group] } = await app.pg.query(
      `INSERT INTO public.marketbot_fee_groups(code, maker_fee_bps, taker_fee_bps)
       VALUES ($1, $2, $3)
       ON CONFLICT (code) DO UPDATE SET maker_fee_bps=EXCLUDED.maker_fee_bps, taker_fee_bps=EXCLUDED.taker_fee_bps
       RETURNING code, maker_fee_bps, taker_fee_bps`,
      [code, maker_fee_bps, taker_fee_bps],
    );
    return { fee_group };
  });

  app.put('/users/:id/fee-group', { bodyLimit: 4096 }, async (req, reply) => {
    const { id } = req.params;
    const { fee_group_code } = req.body ?? {};
    if (!isUUID(id) || (fee_group_code !== null && !isGroupCode(fee_group_code)))
      return reply.code(400).send({ error: 'valid user ID and group code or null required' });

    const { rows: [result] } = await app.pg.query(
      `WITH requested AS (
         SELECT code FROM public.marketbot_fee_groups WHERE code = COALESCE($2, 'standard')
       ), assigned AS (
         UPDATE exchange.users SET fee_group_code=$2
         WHERE id=$1 AND EXISTS (SELECT 1 FROM requested)
         RETURNING id
       )
       SELECT (SELECT code FROM requested) AS fee_group_code, (SELECT id FROM assigned) AS user_id`,
      [id, fee_group_code],
    );
    if (!result.fee_group_code) return reply.code(404).send({ error: 'fee group not found' });
    if (!result.user_id) return reply.code(404).send({ error: 'user not found' });
    return result;
  });
}
