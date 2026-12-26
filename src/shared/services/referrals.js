const referralColumns = `r.id,r.owner_id,r.code,r.label,r.signup_goal,r.is_default,r.created_at,r.fee_discount_bps,
  (SELECT count(*)::int FROM exchange.users u
   WHERE u.referred_by_code_id=r.id AND u.signup_completed_at IS NOT NULL) AS completed_signups`;

export async function customerReferrals(pg, userId) {
  const { rows } = await pg.query(
    `SELECT ${referralColumns} FROM public.marketbot_referral_codes r
     WHERE r.owner_id=$1 ORDER BY r.is_default DESC,r.created_at DESC,r.id`,
    [userId],
  );
  return rows;
}

export async function listReferrals(pg, { ownerId, limit, offset }) {
  const { rows } = await pg.query(
    `SELECT ${referralColumns},owner.username,owner.display_name
       FROM public.marketbot_referral_codes r JOIN exchange.users owner ON owner.id=r.owner_id
       WHERE ($1::uuid IS NULL OR r.owner_id=$1)
       ORDER BY r.created_at DESC,r.id LIMIT $2 OFFSET $3`,
    [ownerId, limit, offset],
  );
  return rows;
}

export async function createReferral(pg, { ownerId, label, signupGoal, feeDiscountBps = 0 }) {
  const { rows } = await pg.query(
    `INSERT INTO public.marketbot_referral_codes(owner_id,label,signup_goal,fee_discount_bps)
     SELECT id,$2,$3,$4 FROM exchange.users WHERE id=$1
     RETURNING id,owner_id,code,label,signup_goal,is_default,created_at,fee_discount_bps,0 AS completed_signups`,
    [ownerId, label, signupGoal, feeDiscountBps],
  );
  return rows[0] ?? null;
}

export async function updateReferralDiscount(pg, id, feeDiscountBps) {
  const { rows } = await pg.query(
    `UPDATE public.marketbot_referral_codes r SET fee_discount_bps=$2 WHERE id=$1
     RETURNING ${referralColumns}`,
    [id, feeDiscountBps],
  );
  return rows[0] ?? null;
}
