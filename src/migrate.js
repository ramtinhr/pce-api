import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';
import { migrateFinancialSchema } from './shared/infrastructure/migrations.js';
import { readFileSync } from 'node:fs';
const pool = createPool(config.db);
try {
  await migrateFinancialSchema(pool);
  if (process.env.DB_RUNTIME_ROLE) {
    if (process.env.DB_RUNTIME_ROLE !== 'marketbot_api_runtime') throw new Error('Unsupported runtime role');
    await pool.query(readFileSync(new URL('../migrations/runtime-grants.sql',import.meta.url),'utf8'));
    console.log('Restricted API runtime grants refreshed.');
  }
  console.log('Financial schema migrations applied.');
} catch (err) {
  console.error(`Financial migration failed: ${err.message}`);
  process.exitCode=1;
} finally { await pool.end(); }
