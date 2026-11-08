// Errors that carry the HTTP status they mean; app.js's error handler sends
// them as {"error": message}.

export function httpError(status, message, extra) {
  const err = new Error(message);
  err.statusCode = status;
  if (extra) Object.assign(err, extra);
  return err;
}

const MISSING_TABLES = new Set(['42P01', '3F000']); // undefined_table, invalid_schema_name
const MISSING_COLUMN = '42703';
const UNIQUE_VIOLATION = '23505';

/**
 * A Postgres error from the exchange schema as the HTTP error it means. That
 * schema is marketbot-engine's: missing tables or columns mean the engine has
 * not run (or not run this version) yet. `uniques` maps a unique index's name
 * to what a clash on it means to the caller.
 */
export function exchangeDbError(err, uniques = {}) {
  if(err.code==='23514' && ['marketbot_reservation_remaining','marketbot_reservation_coverage','marketbot_withdrawal_reservation_state','marketbot_crypto_reservation_state'].includes(err.constraint)) return httpError(409,err.message);
  if (MISSING_TABLES.has(err.code)) {
    if(String(err.message).includes('marketbot_')) return httpError(503,'financial schema is not initialized - run npm run migrate');
    return httpError(503, 'the exchange tables do not exist yet - start marketbot-engine with EXCHANGE_ENABLED=true');
  }
  if (err.code === MISSING_COLUMN) {
    return httpError(503, 'the exchange schema is older than this API - restart marketbot-engine to migrate it');
  }
  if (err.code === UNIQUE_VIOLATION && uniques[err.constraint]) return httpError(409, uniques[err.constraint]);
  return err;
}
