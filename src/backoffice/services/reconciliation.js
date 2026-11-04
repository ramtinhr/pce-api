import { findBalance, readBalanceEntries } from './balances.js';

// Ledger balance per (provider, asset) next to the exchange's live balance - a
// port of marketbot/internal/reconciliation, which the bot also runs as its
// drift alert monitor. The threshold must match the bot's mismatchThreshold.

export const MISMATCH_THRESHOLD = 0.1;

export function statusFor(internal, live, diff) {
  const base = Math.max(Math.abs(internal), Math.abs(live));
  if (base === 0) return 'ok';
  return Math.abs(diff) / base > MISMATCH_THRESHOLD ? 'mismatch' : 'ok';
}

export async function reconcile(pool, redis) {
  const { rows: accounts } = await pool.query(
    `SELECT a.owner_id, a.asset_id,
            COALESCE((SELECT SUM(amount) FROM ledger_entries e WHERE e.account_id = a.id), 0)::numeric(36,18) AS balance,
            (SELECT MAX(created_at) FROM ledger_entries e WHERE e.account_id = a.id) AS last_entry_at
     FROM accounts a
     WHERE a.owner_type = 'provider'
     ORDER BY a.owner_id, a.asset_id`,
  );

  const liveByProvider = new Map((await readBalanceEntries(redis)).map((e) => [e.provider, e]));

  return accounts.map((acc) => {
    const row = {
      provider: acc.owner_id,
      asset: acc.asset_id,
      internal_balance: acc.balance,
      live_balance: null,
      diff: null,
      status: 'no_live_data',
    };

    const entry = liveByProvider.get(acc.owner_id);
    if (entry && !entry.error) {
      row.live_updated_at = entry.updated_at;
      const live = findBalance(entry.balances, acc.asset_id);
      if (live) {
        const total = live.Free + live.Locked;
        const diff = acc.balance - total;
        row.live_balance = total;
        row.diff = diff;
        row.status = statusFor(acc.balance, total, diff);

        // The ledger moves the instant a fill posts; the live balance is a
        // cache on a timer. A reading older than our newest ledger movement is
        // refresh lag, not drift.
        if (row.status === 'mismatch' && acc.last_entry_at && Date.parse(entry.updated_at) < acc.last_entry_at.getTime()) {
          row.status = 'stale_live';
          row.last_ledger_entry_at = acc.last_entry_at;
        }
      }
    }
    return row;
  });
}
