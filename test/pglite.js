import { readFileSync } from 'node:fs';

import { PGlite } from '@electric-sql/pglite';

const EXCHANGE_SCHEMA = readFileSync(new URL('./fixtures/exchange-schema.sql', import.meta.url), 'utf8');

// What lib/db.js sets on node-postgres: NUMERIC and BIGINT as numbers.
const PARSERS = { 1700: (v) => Number.parseFloat(v), 20: (v) => Number.parseInt(v, 10) };

/**
 * A real Postgres (PGlite, in-process) with the exchange schema applied, behind
 * the slice of pg.Pool the API uses: query, and connect for transactions.
 */
export async function exchangeDb() {
  const db = new PGlite({ parsers: PARSERS });
  await db.exec(EXCHANGE_SCHEMA);
  const query = async (sql, params = []) => {
    const r = await db.query(sql, params);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  // PGlite is one connection, which is all a serial test needs.
  const client = { query, release() {} };
  return { query, connect: async () => client, end: () => db.close(), db };
}
