import { isUUID } from '../../shared/infrastructure/exchange.js';
import { httpError } from '../../shared/domain/errors.js';

const names = ['admin', 'warehouse_admin', 'warehouse_keeper'];

export function rolesOf(account) {
  const roles = account.roles === undefined ? [account.role] : account.roles;
  if (!Array.isArray(roles) || !roles.length || roles.some((role) => !names.includes(role))) return [];
  return roles;
}

// Single-role clients can continue using role and site_ids until upgraded.
export function accountAccess(account) {
  const roles = rolesOf(account);
  const keeper_site_ids = account.keeper_site_ids ?? [];
  const manager_site_ids = account.manager_site_ids ?? [];
  const result = { roles, keeper_site_ids, manager_site_ids };
  if (roles.length === 1) {
    result.role = roles[0];
    result.site_ids = roles[0] === 'warehouse_keeper' ? keeper_site_ids : manager_site_ids;
  }
  return result;
}

export async function validateAccess(db, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw httpError(400, 'invalid role selection');
  const roles = rolesOf(input);
  const legacy = input.roles === undefined;
  if (
    !roles.length ||
    roles.length !== new Set(roles).size ||
    (!legacy && (input.role !== undefined || input.site_ids !== undefined)) ||
    (legacy &&
      (input.manager_site_ids !== undefined ||
        input.keeper_site_ids !== undefined ||
        (input.role === 'admin' &&
          input.site_ids !== undefined &&
          (!Array.isArray(input.site_ids) || input.site_ids.length))))
  )
    throw httpError(400, 'invalid role selection');

  function sites(role, field) {
    const ids = legacy && input.role === role ? input.site_ids : (input[field] ?? []);
    if (
      !Array.isArray(ids) ||
      roles.includes(role) !== Boolean(ids.length) ||
      ids.some((id) => typeof id !== 'string' || !isUUID(id))
    )
      throw httpError(400, 'invalid warehouse assignment');
    const normalized = ids.map((id) => id.toLowerCase());
    if (new Set(normalized).size !== ids.length) throw httpError(400, 'duplicate warehouse');
    return normalized;
  }
  const keeper = sites('warehouse_keeper', 'keeper_site_ids');
  const manager = sites('warehouse_admin', 'manager_site_ids');
  const all = [...new Set([...keeper, ...manager])];
  if (all.length) {
    const found = await db.query('SELECT id FROM public.cash_sites WHERE id=ANY($1::uuid[])', [all]);
    if (found.rows.length !== all.length) throw httpError(400, 'unknown warehouse');
  }
  return [roles, keeper, manager];
}
