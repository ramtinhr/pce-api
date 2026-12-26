import { isUUID } from '../../../shared/infrastructure/exchange.js';
import { createReferral, listReferrals, updateReferralDiscount } from '../../../shared/services/referrals.js';

import { isFeeBps } from '../../../shared/services/tradingFees.js';

export default async function referralRoutes(app) {
  app.get('/referrals', async (req, reply) => {
    const { owner_id = null, offset = '0' } = req.query;
    const start = Number(offset);
    if ((owner_id !== null && (typeof owner_id !== 'string' || !isUUID(owner_id))) || !Number.isSafeInteger(start) || start < 0)
      return reply.code(400).send({ error: 'invalid referral filter' });
    const referrals = await listReferrals(app.pg, { ownerId: owner_id, limit: 51, offset: start });
    return { referrals: referrals.slice(0, 50), has_more: referrals.length > 50 };
  });

  app.post('/referrals', { bodyLimit: 4096 }, async (req, reply) => {
    const { owner_id, label = '', signup_goal, fee_discount_bps = 0 } = req.body ?? {};
    if (typeof owner_id !== 'string' || !isUUID(owner_id) || typeof label !== 'string' || label.trim().length > 100 ||
        !Number.isInteger(signup_goal) || signup_goal < 1 || signup_goal > 1000000)
      return reply.code(400).send({ error: 'valid user and signup goal required' });
    if (!isFeeBps(fee_discount_bps))
      return reply.code(400).send({ error: 'fee_discount_bps must be an integer from 0 to 10000' });
    const referral = await createReferral(app.pg, {
      ownerId: owner_id, label: label.trim() || null, signupGoal: signup_goal, feeDiscountBps: fee_discount_bps,
    });
    if (!referral) return reply.code(404).send({ error: 'user not found' });
    return reply.code(201).send({ referral });
  });

  app.patch('/referrals/:id', { bodyLimit: 4096 }, async (req, reply) => {
    const { id } = req.params;
    const { fee_discount_bps } = req.body ?? {};
    if (!isUUID(id)) return reply.code(400).send({ error: 'invalid referral ID' });
    if (!isFeeBps(fee_discount_bps))
      return reply.code(400).send({ error: 'fee_discount_bps must be an integer from 0 to 10000' });
    const referral = await updateReferralDiscount(app.pg, id, fee_discount_bps);
    if (!referral) return reply.code(404).send({ error: 'referral not found' });
    return { referral };
  });
}
