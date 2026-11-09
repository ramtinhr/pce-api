import { httpError } from '../../../shared/domain/errors.js';

// Fixed projections only: no credentials, raw provider payloads or dynamic SQL identifiers.
const SOURCES = {
  'bank-accounts': { table: 'public.marketbot_bank_accounts', user: 'exchange_user_id', columns: 'id,exchange_user_id AS user_id,label,holder_name,iban,created_at', condition: 'archived_at IS NULL' },
  deposits: { table: 'public.marketbot_crypto_deposits', user: 'user_id', columns: 'id,user_id,asset,network,amount::text,status,tx_id,address,created_at', asset: 'asset', status: 'status' },
  payments: { table: 'public.marketbot_payments', user: 'user_id', columns: 'id,user_id,provider,amount::text,status,provider_ref,created_at', status: 'status' },
  ledger: { table: 'exchange.wallet_entries', user: 'user_id', columns: 'id::text,user_id,asset,kind,amount::text,available_after::text,frozen_after::text,locked_after::text,actor,reason,reference_type,reference_id,created_at', asset: 'asset', status: 'kind' },
  auctions: { table: 'public.miniapp_auction_orders', user: 'exchange_user_id', columns: 'id,exchange_user_id AS user_id,symbol,side,price::text,quantity::text,filled_quantity::text,status,created_at', asset: 'symbol', status: 'status' },
};
function integer(raw, fallback, max) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max) throw httpError(400, 'invalid pagination');
  return Number(raw);
}
export default async function operationRecords(app) {
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); });
  app.get('/records/:resource', async req => {
    const source = Object.hasOwn(SOURCES, req.params.resource) && SOURCES[req.params.resource];
    if (!source) throw httpError(404, 'unknown record resource');
    const limit = integer(req.query.limit, 50, 100);
    const offset = integer(req.query.offset, 0, 1000000);
    if (!limit) throw httpError(400, 'limit must be positive');
    const values = [];
    const where = source.condition ? [source.condition] : [];
    for (const [key, column] of [['user_id', source.user], ['status', source.status], ['asset', source.asset]]) {
      const value = req.query[key];
      if (value === undefined || value === '') continue;
      if (!column || typeof value !== 'string' || value.length > 128) throw httpError(400, `invalid ${key} filter`);
      if (key === 'user_id' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw httpError(400, 'invalid user_id');
      values.push(key === 'asset' ? value.toUpperCase() : value);
      where.push(`${column}=$${values.length}`);
    }
    if (req.params.resource === 'bank-accounts') await app.bankAccounts.ready();
    // Miniapp-owned modules may not have been initialized on a fresh installation.
    if (!(await app.pg.query('SELECT to_regclass($1) AS present', [source.table])).rows[0]?.present) throw httpError(503, 'module is not initialized');
    const sql = `SELECT ${source.columns} FROM ${source.table} AS records${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY records.created_at DESC,records.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`;
    const { rows } = await app.pg.query(sql, [...values, limit + 1, offset]);
    return { records: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null };
  });
}
