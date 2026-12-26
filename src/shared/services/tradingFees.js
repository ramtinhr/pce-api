export const isFeeBps = (value) => Number.isInteger(value) && value >= 0 && value <= 10000;

export async function customerTradingFees(pg, userId) {
  const { rows } = await pg.query(
    `SELECT fee_group_code, maker_fee_bps, taker_fee_bps, fee_discount_bps,
            effective_maker_fee_bps, effective_taker_fee_bps
     FROM public.marketbot_user_trading_fees WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}
