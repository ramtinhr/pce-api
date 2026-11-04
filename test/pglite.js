import { readFileSync } from 'node:fs';

import { migrateFinancialSchema } from '../src/shared/infrastructure/migrations.js';

import { PGlite } from '@electric-sql/pglite';

const EXCHANGE_SCHEMA = readFileSync(new URL('./fixtures/exchange-schema.sql', import.meta.url), 'utf8');

// Match production: exact NUMERIC strings, bounded BIGINT counts as numbers.
const PARSERS = { 1700: (v) => v, 20: (v) => Number.parseInt(v, 10) };

/**
 * A real Postgres (PGlite, in-process) with the exchange schema applied, behind
 * the slice of pg.Pool the API uses: query, and connect for transactions.
 */
export async function exchangeDb({migrate=true}={}) {
  const db = new PGlite({ parsers: PARSERS });
  await db.exec(EXCHANGE_SCHEMA);
  const query = async (sql, params = []) => {
    const r = params.length===0 && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, params);
    return { fields: r.fields, rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  // PGlite is one connection, which is all a serial test needs.
  const client = { query, release() {} };
  const pool = { query, connect: async () => client, end: () => db.close(), db };
  try { if(migrate) await migrateFinancialSchema(pool); } catch(err) { await db.close(); throw err; }
  return pool;
}
