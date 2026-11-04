// Assessment only: no accounting history or wallet balances are repaired here.
const SQL = `
WITH running AS MATERIALIZED (
  SELECT e.id, e.wallet_id, e.user_id, e.asset, e.available_after, e.frozen_after, e.locked_after,
    sum(available_delta) OVER wallet_history AS expected_available,
    sum(frozen_delta) OVER wallet_history AS expected_frozen,
    sum(locked_delta) OVER wallet_history AS expected_locked
  FROM exchange.wallet_entries e
  WINDOW wallet_history AS (PARTITION BY wallet_id ORDER BY id ROWS UNBOUNDED PRECEDING)
), snapshot_issues AS MATERIALIZED (
  SELECT wallet_id, id::text AS entry_id, user_id, asset,
    available_after::text AS recorded_available, expected_available::text,
    frozen_after::text AS recorded_frozen, expected_frozen::text,
    locked_after::text AS recorded_locked, expected_locked::text
  FROM running
  WHERE available_after <> expected_available OR frozen_after <> expected_frozen OR locked_after <> expected_locked
), totals AS (
  SELECT wallet_id, sum(available_delta) AS available, sum(frozen_delta) AS frozen, sum(locked_delta) AS locked
  FROM exchange.wallet_entries GROUP BY wallet_id
), wallet_issues AS MATERIALIZED (
  SELECT w.id AS wallet_id, w.user_id, w.asset,
    w.available::text AS recorded_available, coalesce(t.available, 0)::text AS expected_available,
    w.frozen::text AS recorded_frozen, coalesce(t.frozen, 0)::text AS expected_frozen,
    w.locked::text AS recorded_locked, coalesce(t.locked, 0)::text AS expected_locked
  FROM exchange.wallets w LEFT JOIN totals t ON t.wallet_id = w.id
  WHERE w.available <> coalesce(t.available, 0) OR w.frozen <> coalesce(t.frozen, 0) OR w.locked <> coalesce(t.locked, 0)
), identity_issues AS MATERIALIZED (
  SELECT e.id::text AS entry_id, e.wallet_id, e.user_id, e.asset, w.user_id AS wallet_user_id, w.asset AS wallet_asset
  FROM exchange.wallet_entries e JOIN exchange.wallets w ON w.id = e.wallet_id
  WHERE e.user_id <> w.user_id OR e.asset <> w.asset
)
SELECT transaction_timestamp()::text AS assessed_at,
  (SELECT count(*)::text FROM exchange.wallet_entries) AS entries_checked,
  (SELECT count(*)::text FROM exchange.wallets) AS wallets_checked,
  (SELECT count(*)::text FROM snapshot_issues) AS snapshot_mismatches,
  (SELECT count(*)::text FROM wallet_issues) AS wallet_mismatches,
  (SELECT count(*)::text FROM identity_issues) AS identity_mismatches,
  coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT * FROM snapshot_issues ORDER BY entry_id::bigint LIMIT $1) s), '[]'::jsonb) AS snapshot_samples,
  coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT * FROM wallet_issues ORDER BY wallet_id LIMIT $1) s), '[]'::jsonb) AS wallet_samples,
  coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT * FROM identity_issues ORDER BY entry_id::bigint LIMIT $1) s), '[]'::jsonb) AS identity_samples
`;

export async function assessLedger(pool, { sampleLimit = 100 } = {}) {
  if (!Number.isInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 1000) throw new Error('sampleLimit must be 0-1000');
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '60s'");
    const { rows } = await client.query(SQL, [sampleLimit]);
    await client.query('COMMIT');
    const result = rows[0];
    return {
      ...result,
      has_findings: ['snapshot_mismatches', 'wallet_mismatches', 'identity_mismatches'].some(k => result[k] !== '0'),
      note: 'Review findings before correction. Expected snapshots assume complete ledger history ordered by entry id. Missing opening entries or historical writers may explain discrepancies.',
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
