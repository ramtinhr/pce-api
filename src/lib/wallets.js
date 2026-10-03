// Wallets: one per user and asset, and every movement of money in them.
//
// A wallet's money is in three places (see marketbot-engine's schema.ts):
//   available - free to trade, debit or freeze
//   frozen    - held by an admin; nothing can spend it
//   locked    - held by open orders; only the engine moves it
//
// This service makes the admin movements - credit, debit, freeze, unfreeze -
// and the engine makes lock, unlock and trade. Each is one conditional UPDATE
// (a balance can never go negative) and one exchange.wallet_entries row in the
// same transaction, so a wallet always equals the sum of its entries.

import { withTransaction } from './db.js';
import { exchangeDbError, httpError } from './errors.js';
import { amountString, isUUID } from './exchange.js';
import { REASON_MAX } from './users.js';

export const WALLET_STATUSES = ['active', 'frozen', 'closed'];
export const ENTRY_KINDS = ['opening', 'credit', 'debit', 'freeze', 'unfreeze', 'lock', 'unlock', 'trade'];

const ASSET_RE = /^[A-Z0-9]{2,15}$/;
const REFERENCE_TYPE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{8,128}$/;
const IDEMPOTENCY_INDEX = 'wallet_entries_idempotency_key_key';

/**
 * What each movement does to a wallet: the SET, the condition it needs, and
 * which balances it moves which way. $3 is the amount.
 */
const MOVES = {
  credit: { set: 'available = available + $3', where: "status <> 'closed'", deltas: { available: 1 } },
  debit: { set: 'available = available - $3', where: "status = 'active' AND available >= $3", deltas: { available: -1 } },
  // Taking held money itself, e.g. funds seized after a freeze.
  debitFrozen: { set: 'frozen = frozen - $3', where: "status <> 'closed' AND frozen >= $3", deltas: { frozen: -1 } },
  freeze: { set: 'available = available - $3, frozen = frozen + $3', where: "status <> 'closed' AND available >= $3", deltas: { available: -1, frozen: 1 } },
  unfreeze: { set: 'frozen = frozen - $3, available = available + $3', where: "status <> 'closed' AND frozen >= $3", deltas: { available: 1, frozen: -1 } },
};

/** A wallet as the market page shows it, per asset. */
export const BALANCE_COLUMNS = 'asset, status, available, frozen, locked, updated_at';

const WALLET_COLUMNS = `w.id, w.user_id, w.asset, w.status, w.status_reason, w.status_changed_at,
  w.available, w.frozen, w.locked, (w.available + w.frozen + w.locked) AS total, w.created_at, w.updated_at`;
const ENTRY_COLUMNS = `e.id, e.wallet_id, e.user_id, e.asset, e.kind, e.amount, e.available_delta, e.frozen_delta,
  e.locked_delta, e.available_after, e.frozen_after, e.locked_after, e.reference_type, e.reference_id, e.reason,
  e.actor, e.idempotency_key, e.details, e.created_at`;

export function normalizeAsset(raw) {
  const asset = String(raw ?? '').trim().toUpperCase();
  if (!ASSET_RE.test(asset)) throw httpError(400, 'asset must be a coin code such as USDT or IRT');
  return asset;
}

function requireUserId(id) {
  if (!isUUID(id)) throw httpError(400, 'user id must be a UUID');
}

function reasonOf(raw, { required = true } = {}) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    if (required) throw httpError(400, 'reason is required');
    return null;
  }
  if (typeof raw !== 'string') throw httpError(400, 'reason must be a string');
  const reason = raw.trim();
  if (reason.length > REASON_MAX) throw httpError(400, `reason must be at most ${REASON_MAX} characters`);
  return reason;
}

/** A movement request: { amount, reason, reference_type?, reference_id?, source? } plus the Idempotency-Key header. */
export function normalizeMovement(kind, body, idempotencyKey) {
  const b = body ?? {};
  const allowed = new Set(['amount', 'reason', 'reference_type', 'reference_id', ...(kind === 'debit' ? ['source'] : [])]);
  const unknown = Object.keys(b).filter((k) => !allowed.has(k));
  if (unknown.length) throw httpError(400, `unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);

  const amount = amountString(b.amount);
  if (!amount) throw httpError(400, 'amount must be a positive number with at most 8 decimal places');
  let referenceType = null;
  if (b.reference_type !== undefined && b.reference_type !== null) {
    if (!REFERENCE_TYPE_RE.test(String(b.reference_type))) {
      throw httpError(400, 'reference_type must be a short lowercase word such as deposit, withdrawal or adjustment');
    }
    referenceType = b.reference_type;
  }
  let referenceId = null;
  if (b.reference_id !== undefined && b.reference_id !== null) {
    referenceId = String(b.reference_id).trim();
    if (!referenceId || referenceId.length > 128) throw httpError(400, 'reference_id must be 1-128 characters');
  }
  const source = b.source ?? 'available';
  if (source !== 'available' && source !== 'frozen') throw httpError(400, 'source must be available or frozen');
  let key = null;
  if (idempotencyKey !== undefined && idempotencyKey !== null && idempotencyKey !== '') {
    if (!IDEMPOTENCY_KEY_RE.test(String(idempotencyKey))) throw httpError(400, 'Idempotency-Key must be 8-128 visible ASCII characters');
    key = String(idempotencyKey);
  }
  return { amount, reason: reasonOf(b.reason), referenceType, referenceId, source, idempotencyKey: key };
}

export class WalletService {
  /** @param {import('pg').Pool} pg */
  constructor(pg) {
    this.pg = pg;
  }

  async #run(fn) {
    try {
      return await fn();
    } catch (err) {
      throw exchangeDbError(err);
    }
  }

  /** The user's status, or 404. FOR SHARE in a transaction: a status change waits for this movement. */
  async #userStatus(c, userId, { lock = false } = {}) {
    const { rows } = await c.query(`SELECT status FROM exchange.users WHERE id = $1${lock ? ' FOR SHARE' : ''}`, [userId]);
    if (!rows.length) throw httpError(404, 'no such user');
    return rows[0].status;
  }

  async #wallet(c, userId, asset) {
    const { rows } = await c.query(`SELECT ${WALLET_COLUMNS} FROM exchange.wallets w WHERE w.user_id = $1 AND w.asset = $2`, [userId, asset]);
    return rows[0] ?? null;
  }

  async list(userId) {
    requireUserId(userId);
    return this.#run(async () => {
      await this.#userStatus(this.pg, userId);
      const { rows } = await this.pg.query(`SELECT ${WALLET_COLUMNS} FROM exchange.wallets w WHERE w.user_id = $1 ORDER BY w.asset`, [userId]);
      return rows;
    });
  }

  async get(userId, rawAsset) {
    requireUserId(userId);
    const asset = normalizeAsset(rawAsset);
    return this.#run(async () => {
      await this.#userStatus(this.pg, userId);
      const wallet = await this.#wallet(this.pg, userId, asset);
      if (!wallet) throw httpError(404, `the user has no ${asset} wallet`);
      return wallet;
    });
  }

  /** Opens the user's wallet for an asset; an existing one is returned as it is. */
  async open(userId, rawAsset) {
    requireUserId(userId);
    const asset = normalizeAsset(rawAsset);
    return this.#run(() =>
      withTransaction(this.pg, async (c) => {
        if ((await this.#userStatus(c, userId, { lock: true })) === 'closed') throw httpError(409, 'the user is closed');
        const inserted = await c.query(
          'INSERT INTO exchange.wallets (user_id, asset) VALUES ($1, $2) ON CONFLICT (user_id, asset) DO NOTHING RETURNING id',
          [userId, asset],
        );
        return { wallet: await this.#wallet(c, userId, asset), created: inserted.rows.length > 0 };
      }),
    );
  }

  /**
   * Freezes, unfreezes, closes or reopens a wallet. Not a movement of money, so
   * not a ledger entry; the reason and time are kept on the wallet.
   */
  async setStatus(userId, rawAsset, body) {
    requireUserId(userId);
    const asset = normalizeAsset(rawAsset);
    const status = body?.status;
    if (!WALLET_STATUSES.includes(status)) throw httpError(400, `status must be one of ${WALLET_STATUSES.join(', ')}`);
    const reason = reasonOf(body?.reason, { required: status !== 'active' });
    return this.#run(() =>
      withTransaction(this.pg, async (c) => {
        const userStatus = await this.#userStatus(c, userId, { lock: true });
        const { rows } = await c.query(
          'SELECT status, available, frozen, locked FROM exchange.wallets WHERE user_id = $1 AND asset = $2 FOR UPDATE',
          [userId, asset],
        );
        if (!rows.length) throw httpError(404, `the user has no ${asset} wallet`);
        const w = rows[0];
        if (w.status === status) throw httpError(409, `the ${asset} wallet is already ${status}`);
        if (userStatus === 'closed') throw httpError(409, 'the user is closed');
        if (status === 'closed' && (Number(w.available) > 0 || Number(w.frozen) > 0 || Number(w.locked) > 0)) {
          throw httpError(409, `the ${asset} wallet still holds funds - debit them and cancel its orders first`);
        }
        await c.query(
          `UPDATE exchange.wallets SET status = $3, status_reason = $4, status_changed_at = now(), updated_at = now()
            WHERE user_id = $1 AND asset = $2`,
          [userId, asset, status, reason],
        );
        return { wallet: await this.#wallet(c, userId, asset), previous_status: w.status };
      }),
    );
  }

  credit(userId, asset, body, actor, idempotencyKey) {
    return this.move('credit', userId, asset, body, actor, idempotencyKey);
  }

  debit(userId, asset, body, actor, idempotencyKey) {
    return this.move('debit', userId, asset, body, actor, idempotencyKey);
  }

  freeze(userId, asset, body, actor, idempotencyKey) {
    return this.move('freeze', userId, asset, body, actor, idempotencyKey);
  }

  unfreeze(userId, asset, body, actor, idempotencyKey) {
    return this.move('unfreeze', userId, asset, body, actor, idempotencyKey);
  }

  /**
   * One movement: resolves with { wallet, entry, replayed }. A credit opens the
   * wallet if the user has none. With an idempotency key, a repeat of the same
   * request answers with the entry the first one made, and moves nothing.
   */
  async move(kind, userId, rawAsset, body, actor, idempotencyKey) {
    requireUserId(userId);
    const asset = normalizeAsset(rawAsset);
    const m = normalizeMovement(kind, body, idempotencyKey);
    const move = MOVES[kind === 'debit' && m.source === 'frozen' ? 'debitFrozen' : kind];
    if (!move) throw new Error(`unknown wallet movement ${kind}`);

    try {
      return await withTransaction(this.pg, async (c) => {
        if (m.idempotencyKey) {
          const prior = await this.#replay(c, m.idempotencyKey, { kind, userId, asset, amount: m.amount });
          if (prior) return prior;
        }
        if ((await this.#userStatus(c, userId, { lock: true })) === 'closed') throw httpError(409, 'the user is closed');
        if (kind === 'credit') {
          await c.query('INSERT INTO exchange.wallets (user_id, asset) VALUES ($1, $2) ON CONFLICT (user_id, asset) DO NOTHING', [
            userId,
            asset,
          ]);
        }
        const moved = await c.query(
          `UPDATE exchange.wallets SET ${move.set}, updated_at = now()
            WHERE user_id = $1 AND asset = $2 AND ${move.where}
            RETURNING id, available, frozen, locked`,
          [userId, asset, m.amount],
        );
        if (!moved.rows.length) throw await this.#whyNot(c, kind, m, userId, asset);

        const w = moved.rows[0];
        const delta = (sign) => (sign ? (sign > 0 ? m.amount : `-${m.amount}`) : '0');
        const { rows } = await c.query(
          `INSERT INTO exchange.wallet_entries AS e
             (wallet_id, user_id, asset, kind, amount, available_delta, frozen_delta, locked_delta,
              available_after, frozen_after, locked_after, reference_type, reference_id, reason, actor, idempotency_key, details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           RETURNING ${ENTRY_COLUMNS}`,
          [
            w.id, userId, asset, kind, m.amount, delta(move.deltas.available), delta(move.deltas.frozen),
            w.available, w.frozen, w.locked, m.referenceType, m.referenceId, m.reason, actor, m.idempotencyKey,
            kind === 'debit' ? JSON.stringify({ source: m.source }) : null,
          ],
        );
        return { wallet: await this.#wallet(c, userId, asset), entry: rows[0], replayed: false };
      });
    } catch (err) {
      // The same key committed by a concurrent request between our check and our insert.
      if (err.code === '23505' && err.constraint === IDEMPOTENCY_INDEX) {
        const prior = await this.#run(() => this.#replay(this.pg, m.idempotencyKey, { kind, userId, asset, amount: m.amount }));
        if (prior) return prior;
      }
      throw exchangeDbError(err);
    }
  }

  async #replay(c, key, { kind, userId, asset, amount }) {
    const { rows } = await c.query(
      `SELECT ${ENTRY_COLUMNS}, (e.amount = $2::numeric) AS same_amount FROM exchange.wallet_entries e WHERE e.idempotency_key = $1`,
      [key, amount],
    );
    if (!rows.length) return null;
    const { same_amount: sameAmount, ...entry } = rows[0];
    if (entry.kind !== kind || entry.user_id !== userId || entry.asset !== asset || !sameAmount) {
      throw httpError(409, 'this Idempotency-Key was already used for a different request');
    }
    return { wallet: await this.#wallet(c, userId, asset), entry, replayed: true };
  }

  /** Why a conditional update moved nothing, as the error to answer with. */
  async #whyNot(c, kind, m, userId, asset) {
    const w = await this.#wallet(c, userId, asset);
    if (!w) return httpError(404, `the user has no ${asset} wallet`);
    if (w.status === 'closed') return httpError(409, `the ${asset} wallet is closed`);
    if (kind === 'debit' && m.source === 'available' && w.status !== 'active') {
      return httpError(409, `the ${asset} wallet is ${w.status} - it cannot be debited until it is active again`);
    }
    const from = kind === 'unfreeze' || m.source === 'frozen' ? 'frozen' : 'available';
    return httpError(409, `insufficient ${from} ${asset}: the wallet has ${w[from]}, this needs ${m.amount}`, {
      reason: 'insufficient_funds',
    });
  }

  /** The ledger, newest first; `before` is an entry id, for the next page. */
  async entries(userId, { asset, kind, before, limit = 50 } = {}) {
    requireUserId(userId);
    const params = [userId];
    const where = ['e.user_id = $1'];
    if (asset) where.push(`e.asset = $${params.push(normalizeAsset(asset))}`);
    if (kind) {
      if (!ENTRY_KINDS.includes(kind)) throw httpError(400, `kind must be one of ${ENTRY_KINDS.join(', ')}`);
      where.push(`e.kind = $${params.push(kind)}`);
    }
    if (before !== undefined) {
      if (!Number.isSafeInteger(before) || before <= 0) throw httpError(400, 'before must be an entry id');
      where.push(`e.id < $${params.push(before)}`);
    }
    return this.#run(async () => {
      await this.#userStatus(this.pg, userId);
      const { rows } = await this.pg.query(
        `SELECT ${ENTRY_COLUMNS} FROM exchange.wallet_entries e WHERE ${where.join(' AND ')}
          ORDER BY e.id DESC LIMIT $${params.push(limit + 1)}`,
        params,
      );
      const more = rows.length > limit;
      const page = more ? rows.slice(0, limit) : rows;
      return { entries: page, next_before: more ? Number(page.at(-1).id) : null };
    });
  }
}
