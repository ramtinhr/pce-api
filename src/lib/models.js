// Row shapes as the Go API marshalled them. Postgres columns already use the
// JSON names; what differs is `omitempty` - a field Go left out when empty -
// which the pages may test for presence, so it is reproduced here.

import { bestPrice } from './projection.js';

function omitEmpty(row, fields) {
  for (const f of fields) {
    const v = row[f];
    if (v === null || v === undefined || v === '') delete row[f];
  }
  return row;
}

export const execution = (row) => (row ? omitEmpty({ ...row }, ['error_message']) : row);

export const unresolvedOrder = (row) => omitEmpty({ ...row }, ['last_error', 'last_checked_at', 'resolved_at']);

export const requestLog = (row) => omitEmpty({ ...row }, ['error_message']);

export const balanceSnapshot = (row) => omitEmpty({ ...row }, ['execution_id']);

export function projection(row) {
  const out = omitEmpty({ ...row }, ['book', 'notes', 'outcome_detail', 'execution_id']);
  out.best_price = bestPrice(row);
  return out;
}
