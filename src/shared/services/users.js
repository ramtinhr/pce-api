import { asciiDigits, normalizePhone } from '../domain/identity.js';
export { asciiDigits, normalizePhone } from '../domain/identity.js';
// Exchange customers: who they are, and whether they may trade.
//
// The rows live in exchange.users, whose schema marketbot-engine owns; this
// service is the only way users are created or changed. The engine reads a
// user's status when an order is placed and refuses anyone not `active`.

import { normalizeUsername, usernameProblem } from '../domain/identity.js';
import { withTransaction } from '../infrastructure/db.js';
import { exchangeDbError, httpError } from '../domain/errors.js';
import { isUUID } from '../infrastructure/exchange.js';

export const USER_STATUSES = ['pending', 'active', 'suspended', 'closed'];

// Which status may follow which. Closed is final: the account's history stays,
// and its username, email and phone stay taken.
const TRANSITIONS = {
  pending: ['active', 'suspended', 'closed'],
  active: ['suspended', 'closed'],
  suspended: ['active', 'closed'],
  closed: [],
};

const UNIQUES = {
  users_username_key: 'a user with this username already exists',
  users_email_key: 'a user with this email already exists',
  users_phone_key: 'a user with this phone number already exists',
  users_national_id_key: 'a user with this national id already exists',
};

const NAME_MAX = 100;
const NOTE_MAX = 2000;
export const REASON_MAX = 500;

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Persian and Arabic-Indic digits as ASCII: what a Persian keyboard types into a phone or id field. */
/** Iran's 10-digit national code, whose last digit is a checksum of the rest. */
export function isNationalId(code) {
  if (!/^\d{10}$/.test(code) || /^(\d)\1{9}$/.test(code)) return false;
  const sum = [...code.slice(0, 9)].reduce((s, d, i) => s + Number(d) * (10 - i), 0) % 11;
  const check = Number(code[9]);
  return sum < 2 ? check === sum : check === 11 - sum;
}

function isPastDate(s) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  // Date.UTC rolls 2001-02-30 over to March; a real date round-trips.
  return d.toISOString().slice(0, 10) === s && Number(m[1]) >= 1900 && d.getTime() < Date.now();
}

function text(field, value, max, { required = false } = {}) {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    if (required) throw httpError(400, `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw httpError(400, `${field} must be a string`);
  const s = value.trim().replace(/\s+/g, ' ');
  if (s.length > max) throw httpError(400, `${field} must be at most ${max} characters`);
  return s;
}

/** Each profile field: how a submitted value becomes the stored one; null clears it. */
const FIELDS = {
  display_name: (v) => text('display_name', v, NAME_MAX, { required: true }),
  first_name: (v) => text('first_name', v, NAME_MAX),
  last_name: (v) => text('last_name', v, NAME_MAX),
  email: (v) => {
    const s = text('email', v, 254);
    if (s === null) return null;
    const email = s.toLowerCase();
    if (!EMAIL_RE.test(email)) throw httpError(400, 'email is not a valid address');
    return email;
  },
  phone: (v) => {
    const s = text('phone', v, 32);
    if (s === null) return null;
    const phone = normalizePhone(s);
    if (!phone) throw httpError(400, 'phone must be an international number such as +989121234567, or an Iranian mobile such as 09121234567');
    return phone;
  },
  national_id: (v) => {
    const s = text('national_id', v, 32);
    if (s === null) return null;
    const id = asciiDigits(s).replace(/[\s-]/g, '');
    if (!isNationalId(id)) throw httpError(400, 'national_id is not a valid 10-digit national code');
    return id;
  },
  birth_date: (v) => {
    const s = text('birth_date', v, 10);
    if (s === null) return null;
    if (!isPastDate(s)) throw httpError(400, 'birth_date must be a past date as YYYY-MM-DD');
    return s;
  },
  kyc_level: (v) => {
    if (!Number.isInteger(v) || v < 0 || v > 3) throw httpError(400, 'kyc_level must be 0, 1, 2 or 3');
    return v;
  },
  note: (v) => text('note', v, NOTE_MAX),
};

const CREATE_ONLY = ['username', 'is_demo', 'status'];

/**
 * A create or update body as the columns to write. Unknown fields are refused
 * rather than ignored, so a typo does not look like it saved.
 */
export function normalizeUserInput(body, { create = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'expected a JSON object');
  const allowed = new Set([...Object.keys(FIELDS), ...(create ? CREATE_ONLY : [])]);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length) {
    const hint = unknown.some((k) => CREATE_ONLY.includes(k)) ? ' (username and is_demo are fixed at creation; status has its own endpoint)' : '';
    throw httpError(400, `unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}${hint}`);
  }

  const value = {};
  for (const [field, normalize] of Object.entries(FIELDS)) {
    if (field in body && !(create && field === 'display_name')) value[field] = normalize(body[field]);
  }

  if (create) {
    const username = normalizeUsername(body.username);
    const bad = usernameProblem(username);
    if (bad) throw httpError(400, bad);
    value.username = username;
    const fullName = [value.first_name, value.last_name].filter(Boolean).join(' ');
    value.display_name = text('display_name', body.display_name, NAME_MAX) ?? (fullName || username);
    if ('is_demo' in body && typeof body.is_demo !== 'boolean') throw httpError(400, 'is_demo must be true or false');
    value.is_demo = body.is_demo === true;
    const status = body.status ?? 'active';
    if (status !== 'active' && status !== 'pending') throw httpError(400, 'a new user is active or pending');
    value.status = status;
  } else if (!Object.keys(value).length) {
    throw httpError(400, 'nothing to change');
  }
  return value;
}

function parseUserId(id) {
  if (!isUUID(id)) throw httpError(400, 'user id must be a UUID');
  return id;
}

export const USER_COLUMNS = `u.id, u.username, u.display_name, u.first_name, u.last_name, u.email, u.phone,
  u.national_id, to_char(u.birth_date, 'YYYY-MM-DD') AS birth_date, u.status, u.status_reason, u.status_changed_at,
  u.kyc_level, u.is_demo, u.note, u.created_by, u.created_at, u.updated_at`;

export class UserService {
  /** @param {import('pg').Pool} pg */
  constructor(pg) {
    this.pg = pg;
  }

  async #run(fn) {
    try {
      return await fn();
    } catch (err) {
      throw exchangeDbError(err, UNIQUES);
    }
  }

  /** A page of users, newest first, with the total that match. */
  async list({ status, q, isDemo, kycLevel, limit = 50, offset = 0 } = {}) {
    const params = [];
    const where = [];
    if (status) {
      if (!USER_STATUSES.includes(status)) throw httpError(400, `status must be one of ${USER_STATUSES.join(', ')}`);
      where.push(`u.status = $${params.push(status)}`);
    }
    if (isDemo !== undefined) where.push(`u.is_demo = $${params.push(isDemo)}`);
    if (kycLevel !== undefined) where.push(`u.kyc_level = $${params.push(kycLevel)}`);
    if (q) {
      const like = `%${String(q).trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const n = params.push(like);
      where.push(`(u.username ILIKE $${n} OR u.display_name ILIKE $${n} OR u.email ILIKE $${n} OR u.phone ILIKE $${n} OR u.national_id ILIKE $${n})`);
    }
    return this.#run(async () => {
      const { rows } = await this.pg.query(
        `SELECT ${USER_COLUMNS}, count(*) OVER () AS total
           FROM exchange.users u ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY u.created_at DESC, u.id
          LIMIT $${params.push(limit)} OFFSET $${params.push(offset)}`,
        params,
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      return { users: rows.map(({ total: _, ...u }) => u), total };
    });
  }

  async get(id) {
    parseUserId(id);
    const { rows } = await this.#run(() => this.pg.query(`SELECT ${USER_COLUMNS} FROM exchange.users u WHERE u.id = $1`, [id]));
    if (!rows.length) throw httpError(404, 'no such user');
    return rows[0];
  }

  async create(body, actor) {
    const v = normalizeUserInput(body, { create: true });
    const columns = [...Object.keys(v), 'created_by'];
    const values = [...Object.values(v), actor];
    const { rows } = await this.#run(() =>
      this.pg.query(
        `INSERT INTO exchange.users AS u (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING ${USER_COLUMNS}`,
        values,
      ),
    );
    return rows[0];
  }

  async update(id, body, actor = 'system') {
    parseUserId(id);
    const v = normalizeUserInput(body);
    const params = [id];
    const sets = Object.entries(v).map(([column, value]) => `${column} = $${params.push(value)}`);
    return this.#run(() =>
      withTransaction(this.pg, async (c) => {
        const current = await c.query(`SELECT ${USER_COLUMNS} FROM exchange.users u WHERE u.id = $1 FOR UPDATE`, [id]);
        if (!current.rows.length) throw httpError(404, 'no such user');
        if (current.rows[0].status === 'closed') throw httpError(409, 'the user is closed and can no longer be changed');
        const { rows } = await c.query(
          `UPDATE exchange.users u SET ${sets.join(', ')}, updated_at = now() WHERE u.id = $1 RETURNING ${USER_COLUMNS}`,
          params,
        );
        await c.query(`INSERT INTO public.marketbot_customer_audit(user_id,actor,action,before_record,after_record) VALUES($1,$2,'profile.updated',$3,$4)`, [id,actor,JSON.stringify(current.rows[0]),JSON.stringify(rows[0])]);
        return rows[0];
      }),
    );
  }

  /**
   * Moves a user to another status. Suspending and closing need a reason.
   * Closing needs every wallet empty and no open orders, and closes the wallets.
   */
  async setStatus(id, body, actor = 'system') {
    parseUserId(id);
    const status = body?.status;
    if (!USER_STATUSES.includes(status)) throw httpError(400, `status must be one of ${USER_STATUSES.join(', ')}`);
    const reason = text('reason', body?.reason, REASON_MAX, { required: status === 'suspended' || status === 'closed' });

    return this.#run(() =>
      withTransaction(this.pg, async (c) => {
        // FOR UPDATE: an order placed meanwhile (the engine reads the status
        // FOR SHARE) commits before this, or sees the new status.
        const current = await c.query(`SELECT ${USER_COLUMNS} FROM exchange.users u WHERE u.id = $1 FOR UPDATE`, [id]);
        if (!current.rows.length) throw httpError(404, 'no such user');
        const previous = current.rows[0].status;
        if (previous === status) throw httpError(409, `the user is already ${status}`);
        if (!TRANSITIONS[previous].includes(status)) throw httpError(409, `a ${previous} user cannot become ${status}`);

        if (status === 'closed') {
          const { rows } = await c.query(
            `SELECT
               (SELECT string_agg(asset, ', ' ORDER BY asset) FROM exchange.wallets
                 WHERE user_id = $1 AND (available > 0 OR frozen > 0 OR locked > 0)) AS funded,
               (SELECT count(*)::int FROM exchange.orders WHERE user_id = $1 AND status IN ('open', 'partial')) AS open_orders`,
            [id],
          );
          if (rows[0].open_orders > 0) throw httpError(409, `the user has ${rows[0].open_orders} open order(s) - cancel them first`);
          if (rows[0].funded) throw httpError(409, `the user still holds funds in: ${rows[0].funded} - debit them first`);
          await c.query(
            `UPDATE exchange.wallets SET status = 'closed', status_reason = $2, status_changed_at = now(), updated_at = now()
              WHERE user_id = $1 AND status <> 'closed'`,
            [id, 'user closed'],
          );
        }

        const { rows } = await c.query(
          `UPDATE exchange.users u SET status = $2, status_reason = $3, status_changed_at = now(), updated_at = now()
            WHERE u.id = $1 RETURNING ${USER_COLUMNS}`,
          [id, status, reason],
        );
        await c.query(`INSERT INTO public.marketbot_customer_audit(user_id,actor,action,before_record,after_record) VALUES($1,$2,'status.changed',$3,$4)`, [id,actor,JSON.stringify(current.rows[0]),JSON.stringify(rows[0])]);
        return { user: rows[0], previous_status: previous };
      }),
    );
  }
}
