import { httpError } from '../domain/errors.js';

export const RESERVATION_COLUMNS = `id,wallet_id,purpose,reference_id,trim_scale(amount)::text AS amount,
  trim_scale(remaining_amount)::text AS remaining_amount,trim_scale(consumed_amount)::text AS consumed_amount,
  trim_scale(released_amount)::text AS released_amount,created_by,created_at,updated_at`;
export async function adminReservation(c,id,walletId,amount) {
  const row=(await c.query(`SELECT ${RESERVATION_COLUMNS},remaining_amount >= $3::numeric AS sufficient
    FROM public.marketbot_wallet_reservations WHERE id=$1 AND wallet_id=$2 AND purpose='admin_hold' FOR UPDATE`,[id,walletId,amount])).rows[0];
  if(!row || !row.sufficient) throw httpError(409,'admin reservation missing or insufficient reserved funds');
  return row;
}
export async function listReservations(c,userId,asset) {
  return (await c.query(`SELECT ${RESERVATION_COLUMNS} FROM public.marketbot_wallet_reservations
    WHERE wallet_id=(SELECT id FROM exchange.wallets WHERE user_id=$1 AND asset=$2) ORDER BY created_at,id`,[userId,asset])).rows;
}
