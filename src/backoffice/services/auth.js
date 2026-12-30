import { accountAccess, validateAccess } from './access.js';
import { authenticatorSettings, verifyAuthenticator } from '../../shared/services/authenticator.js';
import { withTransaction } from '../../shared/infrastructure/db.js';
import { normalizeUsername, usernameProblem } from '../../shared/domain/identity.js';
export { normalizeUsername, usernameProblem, USERNAME_RE } from '../../shared/domain/identity.js';
// Dashboard login: admin accounts and their sessions, both in Postgres.
//
// Passwords are scrypt-hashed. A session is a random 256-bit token handed to
// the browser in an HttpOnly, SameSite=Strict cookie; only its SHA-256 is
// stored, so a leaked table does not log anyone in. Sessions end on logout, on
// a password change, after SESSION_IDLE_MINUTES without a request, and in any
// case SESSION_TTL_HOURS after login.

import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

export const SESSION_COOKIE = 'mb_backoffice_session';

// N=2^15 is OWASP's floor for scrypt. 128*N*r is exactly Node's default 32MiB
// maxmem, which it refuses, hence the explicit ceiling.
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 64;


export const PASSWORD_MIN = 12;
const PASSWORD_MAX = 256;

// Written only after this long without one, so a page polling every few
// seconds costs a read per request, not a write.
const TOUCH_EVERY_MS = 60_000;

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(key, expected);
}

// Compared against when the username does not exist, so a miss takes as long
// as a wrong password and the response time does not list the accounts.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

const sha256 = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** Null when acceptable, otherwise why not. */
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  return null;
}



/**
 * Admins and sessions. The tables are this service's own - the bot never
 * reads them - so migration 014 creates them before the runtime starts.
 */
export class AuthStore {
  /**
   * @param {import('pg').Pool} pg
   * @param {{ ttlHours?: number, idleMinutes?: number, bootstrap?: { username?: string, password?: string }, log?: object }} [opts]
   */
  constructor(pg, { ttlHours = 12, idleMinutes = 120, bootstrap = {}, log = null } = {}) {
    this.pg = pg;
    this.ttlMs = ttlHours * 3600_000;
    this.idleMs = idleMinutes * 60_000;
    this.bootstrap = bootstrap;
    this.log = log;
    this.readyPromise = null;
  }

  get ttlSeconds() {
    return Math.floor(this.ttlMs / 1000);
  }

  /** Checks the migrated tables and bootstraps the first admin; failures are retried. */
  ready() {
    if (!this.readyPromise) {
      this.readyPromise = this.init().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  async init() {
    await this.pg.query('SELECT id, username, password_hash FROM public.dashboard_admins LIMIT 0');
    await this.pg.query('SELECT token_hash, admin_id FROM public.dashboard_sessions LIMIT 0');
    const username = normalizeUsername(this.bootstrap.username);
    const password = this.bootstrap.password;
    if (!username || !password) return;
    const { rows } = await this.pg.query('SELECT count(*)::int AS n FROM dashboard_admins');
    if (rows[0].n > 0) return;
    const problem = usernameProblem(username) || passwordProblem(password);
    if (problem) {
      this.log?.error(`ADMIN_USERNAME/ADMIN_PASSWORD not used: ${problem}`);
      return;
    }
    await this.pg.query(
      'INSERT INTO dashboard_admins (username, password_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING',
      [username, await hashPassword(password)],
    );
    this.log?.info({ username }, 'created the first dashboard admin from ADMIN_USERNAME');
  }

  /** The signed-in admin for a session token, or null. */
  async authenticate(token) {
    if (!token) return null;
    await this.ready();
    const hash = sha256(token);
    const { rows } = await this.pg.query(
      `SELECT a.id, a.username, a.roles, a.keeper_site_ids, a.manager_site_ids, s.last_seen_at
         FROM dashboard_sessions s JOIN dashboard_admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND s.last_seen_at > now() - ($2::float8 * interval '1 millisecond')`,
      [hash, this.idleMs],
    );
    if (!rows.length) return null;
    const row = rows[0];
    if (Date.now() - new Date(row.last_seen_at).getTime() > TOUCH_EVERY_MS) {
      await this.pg.query('UPDATE dashboard_sessions SET last_seen_at = now() WHERE token_hash = $1', [hash]);
    }
    return { id: Number(row.id), username: row.username, ...accountAccess(row), sessionHash: hash };
  }

  /** A new session for a correct username and password, or null. */
  async login(rawUsername, password, { ip = null, userAgent = null, authenticatorCode } = {}) {
    await this.ready();
    const username = normalizeUsername(rawUsername);
    const { rows } = await this.pg.query('SELECT id, username, password_hash, roles, keeper_site_ids, manager_site_ids FROM dashboard_admins WHERE username = $1', [username]);
    const admin = rows[0];
    const ok = await verifyPassword(String(password), admin ? admin.password_hash : await DUMMY_HASH);
    if (!admin || !ok) return null;

    return withTransaction(this.pg, async (db) => {
      const factor = await verifyAuthenticator(db, 'admin', admin.id, authenticatorCode);
      if (factor) return { factor };
      const token = crypto.randomBytes(32).toString('base64url');
      await db.query(
        `INSERT INTO dashboard_sessions (token_hash, admin_id, expires_at, ip, user_agent)
         VALUES ($1, $2, now() + ($3::float8 * interval '1 millisecond'), $4, $5)`,
        [sha256(token), admin.id, this.ttlMs, ip, userAgent ? String(userAgent).slice(0, 300) : null],
      );
      await db.query('UPDATE dashboard_admins SET last_login_at = now() WHERE id = $1', [admin.id]);
      // Expired rows are only ever read past; clear them while here.
      await db.query(
        `DELETE FROM dashboard_sessions WHERE expires_at < now() OR last_seen_at < now() - ($1::float8 * interval '1 millisecond')`,
        [this.idleMs],
      );
      return { token, admin: { id: Number(admin.id), username: admin.username, ...accountAccess(admin) } };
    });
  }

  async settings(admin, action, code, password) {
    if (action) {
      const { rows } = await this.pg.query('SELECT password_hash FROM dashboard_admins WHERE id=$1', [admin.id]);
      if (typeof password !== 'string' || password.length > 1024 || !rows[0] || !await verifyPassword(password, rows[0].password_hash))
        throw Object.assign(new Error('Current password is incorrect'), { statusCode: 400 });
    }
    return authenticatorSettings(this.pg, 'admin', admin.id, admin.username, action, code);
  }

  async logout(token) {
    if (!token) return;
    await this.ready();
    await this.pg.query('DELETE FROM dashboard_sessions WHERE token_hash = $1', [sha256(token)]);
  }

  async listAdmins() {
    await this.ready();
    const { rows } = await this.pg.query(
      `SELECT a.id, a.username, a.roles, a.keeper_site_ids, a.manager_site_ids, a.created_at, a.last_login_at, a.password_changed_at, c.username AS created_by,
              (SELECT count(*)::int FROM dashboard_sessions s
                WHERE s.admin_id = a.id AND s.expires_at > now()
                  AND s.last_seen_at > now() - ($1::float8 * interval '1 millisecond')) AS active_sessions
         FROM dashboard_admins a LEFT JOIN dashboard_admins c ON c.id = a.created_by
        ORDER BY a.created_at, a.id`,
      [this.idleMs],
    );
    return rows.map((r) => ({ ...r, ...accountAccess(r), id: Number(r.id) }));
  }

  async createAdmin(rawUsername, password, createdBy, access = {roles:['admin']}, sites) {
    const grants = await validateAccess(this.pg,typeof access==='string'?{role:access,site_ids:sites}:access);
    await this.ready();
    const username = normalizeUsername(rawUsername);
    const problem = usernameProblem(username) || passwordProblem(password);
    if (problem) throw httpError(400, problem);
    const { rows } = await this.pg.query(
      `INSERT INTO dashboard_admins (username, password_hash, created_by, roles, keeper_site_ids, manager_site_ids) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (username) DO NOTHING RETURNING id, username, roles, keeper_site_ids, manager_site_ids, created_at`,
      [username, await hashPassword(password), createdBy, ...grants],
    );
    if (!rows.length) throw httpError(409, `an admin named ${username} already exists`);
    return { ...rows[0], ...accountAccess(rows[0]), id: Number(rows[0].id) };
  }

  async changeAccess(id,actor,access) {
    return withTransaction(this.pg,async db=>{
      const grants=await validateAccess(db,access);
      if (id === actor.id && !grants[0].includes('admin')) {
        throw httpError(403, 'cannot remove your own administrator role');
      }
      const locked=await db.query('SELECT id,roles FROM dashboard_admins WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[actor.id,id]);
      if(!locked.rows.some(a=>Number(a.id)===actor.id && a.roles.includes('admin')))throw httpError(403,'admin required');
      const changed=await db.query('UPDATE dashboard_admins SET roles=$2,keeper_site_ids=$3,manager_site_ids=$4 WHERE id=$1 RETURNING id,username,roles,keeper_site_ids,manager_site_ids',[id,...grants]);
      if(!changed.rows.length)throw httpError(404,'no such admin');
      await db.query('DELETE FROM dashboard_sessions WHERE admin_id=$1',[id]);
      return {...changed.rows[0],...accountAccess(changed.rows[0])};
    });
  }

  async deleteAdmin(id, actor) {
    await this.ready();
    if (id === actor.id) throw httpError(400, 'you cannot remove your own account');
    const { rowCount } = await this.pg.query('DELETE FROM dashboard_admins WHERE id = $1', [id]);
    if (!rowCount) throw httpError(404, 'no such admin');
  }

  /** Sets an admin's password and ends their sessions - all but `keepSession`, when given. */
  async setPassword(id, password, { keepSession = null } = {}) {
    await this.ready();
    const problem = passwordProblem(password);
    if (problem) throw httpError(400, problem);
    const { rowCount } = await this.pg.query(
      'UPDATE dashboard_admins SET password_hash = $1, password_changed_at = now() WHERE id = $2',
      [await hashPassword(password), id],
    );
    if (!rowCount) throw httpError(404, 'no such admin');
    await this.pg.query('DELETE FROM dashboard_sessions WHERE admin_id = $1 AND token_hash IS DISTINCT FROM $2', [id, keepSession]);
  }

  async changeOwnPassword(actor, currentPassword, newPassword) {
    await this.ready();
    const { rows } = await this.pg.query('SELECT password_hash FROM dashboard_admins WHERE id = $1', [actor.id]);
    if (!rows.length || !(await verifyPassword(String(currentPassword ?? ''), rows[0].password_hash))) {
      throw httpError(400, 'current password is incorrect');
    }
    await this.setPassword(actor.id, newPassword, { keepSession: actor.sessionHash });
  }
}

/**
 * Failed logins per address and per address+username, in memory: one API
 * process sits behind nginx, and a restart forgetting the count is harmless.
 * Keyed on the pair rather than the username alone so that someone guessing at
 * an account cannot lock its owner out.
 */
export class LoginThrottle {
  constructor({ windowMs = 15 * 60_000, perAccount = 5, perAddress = 30 } = {}) {
    this.windowMs = windowMs;
    this.limits = { account: perAccount, address: perAddress };
    this.failures = new Map();
  }

  keys(ip, username) {
    return { account: `a:${ip}:${normalizeUsername(username)}`, address: `i:${ip}` };
  }

  recent(key, now) {
    const list = (this.failures.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Seconds until another attempt is allowed; 0 when it is. */
  retryAfter(ip, username, now = Date.now()) {
    const keys = this.keys(ip, username);
    let wait = 0;
    for (const kind of ['account', 'address']) {
      const list = this.recent(keys[kind], now);
      if (list.length >= this.limits[kind]) wait = Math.max(wait, list[0] + this.windowMs - now);
    }
    return Math.ceil(wait / 1000);
  }

  fail(ip, username, now = Date.now()) {
    const keys = this.keys(ip, username);
    for (const key of Object.values(keys)) this.failures.set(key, [...this.recent(key, now), now]);
  }

  succeed(ip, username) {
    this.failures.delete(this.keys(ip, username).account);
  }
}

export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** Secure whenever the browser reached us over HTTPS, which behind nginx is X-Forwarded-Proto. */
export function sessionCookie(req, value, maxAgeSeconds) {
  const secure = req.protocol === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/backoffice/v1; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}
