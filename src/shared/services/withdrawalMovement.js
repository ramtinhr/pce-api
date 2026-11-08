import { httpError } from '../domain/errors.js';

export async function withdrawalMovement(c, w, amount, kind, actor, reason) {
  // Amounts stay decimal strings. Conditional SQL prevents overspending.
  const freeze = kind === 'freeze';
  const debit = kind === 'debit';
  const { rows } = await c.query(`UPDATE exchange.wallets SET
    available = available ${freeze ? '-' : '+'} $3::numeric * ${debit ? '0' : '1'},
    frozen = frozen ${freeze ? '+' : '-'} $3::numeric, updated_at = now()
    WHERE user_id = $1 AND asset = $2 AND status <> 'closed'
    AND ${freeze ? 'available' : 'frozen'} >= $3::numeric
    RETURNING id, available::text, frozen::text, locked::text`, [w.exchange_user_id, w.asset, amount]);
  if (!rows.length) throw httpError(409, 'wallet unavailable or insufficient funds');
  const wallet = rows[0];
  await c.query(`INSERT INTO exchange.wallet_entries
    (wallet_id, user_id, asset, kind, amount, available_delta, frozen_delta, locked_delta,
     available_after, frozen_after, locked_after, reference_type, reference_id, reason, actor, details)
    VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,'withdrawal',$11,$12,$13,$14)`,
  [wallet.id, w.exchange_user_id, w.asset, kind, amount, debit ? '0' : freeze ? `-${amount}` : amount,
    freeze ? amount : `-${amount}`, wallet.available, wallet.frozen, wallet.locked, w.id, reason, actor,
    JSON.stringify(debit ? { source: 'frozen' } : {})]);
}
