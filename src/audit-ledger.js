import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';
import { assessLedger } from './shared/services/ledgerAudit.js';

const pool = createPool({ ...config.db, connectionTimeoutMillis: 3000 });
try {
  const result = await assessLedger(pool);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.has_findings ? 2 : 0;
} catch (err) {
  // Avoid printing connection settings or SQL parameters in an operator report.
  process.stderr.write(`Ledger assessment failed (${err.code || 'unknown error'}). Check database connectivity, permissions and schema.\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
