import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { isFeeBps } from '../../../shared/services/tradingFees.js';

const isGroupCode = (code) => typeof code === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(code);

export default async function feeGroupRoutes(app) {
  app.get('/fee-groups', async () => {
    const { rows } = await app.pg.query(
      'SELECT code, maker_fee_bps, taker_fee_bps, threshold_irt FROM public.marketbot_fee_groups ORDER BY code',
    );
    return { fee_groups: rows };
  });

  app.put('/fee-groups/:code', { bodyLimit: 4096 }, async (req, reply) => {
    const { code } = req.params;
    const { maker_fee_bps, taker_fee_bps, threshold_irt } = req.body ?? {};
    if (!isGroupCode(code) || !isFeeBps(maker_fee_bps) || !isFeeBps(taker_fee_bps))
      return reply.code(400).send({ error: 'valid group code and integer maker and taker rates from 0 to 10000 required' });

    if (threshold_irt != null && (['standard','institutional'].includes(code) ||
        typeof threshold_irt !== 'string' || !/^[1-9][0-9]{0,17}$/.test(threshold_irt)))
      return reply.code(400).send({ error: 'expected a positive whole IRT threshold for an eligible group' });
    const result = await app.pg.query(
      `INSERT INTO public.marketbot_fee_groups(code, maker_fee_bps, taker_fee_bps, threshold_irt)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (code) DO UPDATE SET maker_fee_bps=EXCLUDED.maker_fee_bps, taker_fee_bps=EXCLUDED.taker_fee_bps,
         threshold_irt=CASE WHEN $5 THEN EXCLUDED.threshold_irt ELSE marketbot_fee_groups.threshold_irt END
       RETURNING code, maker_fee_bps, taker_fee_bps, threshold_irt`,
      [code, maker_fee_bps, taker_fee_bps, threshold_irt ?? null, threshold_irt !== undefined],
    ).catch(error => {
      if (error.code === '23505') return null;
      throw error;
    });
    if (!result) return reply.code(409).send({ error: 'volume threshold already assigned' });
    return { fee_group: result.rows[0] };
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
    if (fee_group_code === null) {
      const { rows } = await app.pg.query('SELECT effective_group FROM public.marketbot_vip WHERE user_id=$1', [id]);
      result.fee_group_code = rows[0].effective_group;
    }
    return result;
  });
}
