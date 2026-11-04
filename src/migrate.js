import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';
import { migrateFinancialSchema } from './shared/infrastructure/migrations.js';
const pool = createPool(config.db);
try {
  await migrateFinancialSchema(pool);
  console.log('Financial schema migrations applied.');
} catch (err) {
  console.error(`Financial migration failed: ${err.message}`);
  process.exitCode=1;
} finally { await pool.end(); }
