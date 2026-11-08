import { readFileSync } from 'node:fs';
import { config } from './config.js';
import { createPool, withTransaction } from './shared/infrastructure/db.js';
import { migrateFinancialSchema } from './shared/infrastructure/migrations.js';

if (process.env.NODE_ENV === 'production') {
  throw new Error('Development database setup is not allowed in production');
}

const pool = createPool(config.db);
try {
  await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(684921071)');
    const { rows } = await client.query("SELECT to_regnamespace('exchange') AS schema");
    if (rows[0].schema) {
      console.log('Exchange schema already exists; leaving it unchanged.');
      return;
    }
    await client.query(readFileSync(new URL('../test/fixtures/exchange-schema.sql', import.meta.url), 'utf8'));
    console.log('Development exchange schema created from the test snapshot.');
  });
  await migrateFinancialSchema(pool);
  console.log('Development database ready.');
} catch (err) {
  console.error(`Development database setup failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
