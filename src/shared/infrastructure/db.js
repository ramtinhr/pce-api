import pg from 'pg';

// Accounting values must survive database -> JavaScript -> database unchanged.
// Reports explicitly opt into approximate numbers through reportingDb below.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => v);
// COUNT(*) is bigint. Counts here are far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => (v === null ? null : Number.parseInt(v, 10)));
// DATE() is kept as its YYYY-MM-DD text: parsing it into a Date would place it
// at local midnight and shift the day for anyone east or west of UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

export function createPool(dbConfig) {
  return new pg.Pool({
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    database: dbConfig.database,
    ssl: dbConfig.ssl ? { rejectUnauthorized: false } : false,
    max: 10,
    connectionTimeoutMillis: dbConfig.connectionTimeoutMillis ?? 5000,
    // Day bucketing (DATE(created_at)) must not depend on the server's zone.
    options: '-c timezone=UTC',
  });
}

/** Runs `fn(client)` in one transaction on one connection: committed if it returns, rolled back if it throws. */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Tiny WHERE builder for pg's positional parameters, so filters can be added
 * conditionally without hand-numbering $1, $2, ...
 */
export class Where {
  constructor() {
    this.clauses = [];
    this.params = [];
  }

  /** Adds a clause; each `?` in it is bound to the next value. */
  add(clause, ...values) {
    let i = 0;
    const sql = clause.replace(/\?/g, () => {
      this.params.push(values[i++]);
      return `$${this.params.length}`;
    });
    this.clauses.push(`(${sql})`);
    return this;
  }

  /** Binds a value without a clause, returning its placeholder. */
  bind(value) {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  get sql() {
    return this.clauses.length ? `WHERE ${this.clauses.join(' AND ')}` : '';
  }
}

/** Legacy read-only analytics use approximate numbers for charts/calculations.
 * Never use this adapter for accounting commands or customer balance reads.
 * Conversion uses column types, so IDs, text and JSON are not rewritten.
 */
export function reportingDb(pool) {
  return {
    async query(sql, params) {
      const result = await pool.query(sql, params);
      const numericColumns = (result.fields ?? [])
        .filter((f) => f.dataTypeID === 1700).map((f) => f.name);
      return { ...result, rows: result.rows.map((row) => {
        const out = { ...row };
        for (const name of numericColumns) if (out[name] !== null) out[name] = Number(out[name]);
        return out;
      }) };
    },
  };
}
