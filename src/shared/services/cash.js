import { withTransaction } from '../infrastructure/db.js';
import { httpError } from '../domain/errors.js';
import { isUUID } from '../infrastructure/exchange.js';

export function requireValue(ok, message = 'invalid cash request', status = 400) {
  if (!ok) throw httpError(status, message);
}
export function location({ latitude, longitude }) {
  requireValue(
    Number.isFinite(latitude) &&
      Math.abs(latitude) <= 90 &&
      Number.isFinite(longitude) &&
      Math.abs(longitude) <= 180,
  );
  return [latitude, longitude];
}
export function amount(value) {
  requireValue(Number.isInteger(value) && value > 0 && value <= 2147483647);
  return value;
}
export function label(value) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= 250);
  return value.trim();
}
export function uuid(value) {
  requireValue(typeof value === 'string' && isUUID(value));
  return value.toLowerCase();
}

// Haversine's intermediate value increases monotonically with great-circle distance.
export function allocate(order, sites) {
  const rad = Math.PI / 180;
  const distance = (s) =>
    Math.sin(((s.latitude - order.latitude) * rad) / 2) ** 2 +
    Math.cos(order.latitude * rad) *
      Math.cos(s.latitude * rad) *
      Math.sin(((s.longitude - order.longitude) * rad) / 2) ** 2;
  const ranked = [...sites].sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id));
  const single = ranked.find((s) => s.available >= order.amount);
  const target = single ?? ranked[0];
  if (!target) return null;
  const shortfall = Math.max(0, order.amount - target.available);
  return { site_id: target.id, address: target.address, amount: order.amount, shortfall };
}

export async function participants(db, buyer, receiver) {
  const { rows } = await db.query(
    `SELECT id,phone,national_id FROM exchange.users
    WHERE id IN ($1,$2) AND status='active' AND NOT is_demo AND kyc_level>=1
    AND phone IS NOT NULL AND national_id IS NOT NULL ORDER BY id FOR SHARE`,
    [buyer, receiver],
  );
  const count = buyer === receiver ? 1 : 2;
  requireValue(
    rows.length === count &&
      new Set(rows.map((r) => r.phone)).size === count &&
      new Set(rows.map((r) => r.national_id)).size === count &&
      rows.every((r) => r.national_id.trim()),
    'verified participants required',
    403,
  );
  return rows;
}

export class Cash {
  constructor(pg, { autoApproveBelow = 2000, autoApprovalEnabled = false } = {}) {
    this.autoApprovalLimit = autoApprovalEnabled === true ? amount(autoApproveBelow) : 0;
    this.pg = pg;
  }

  async site(body) {
    return (
      await this.pg.query(
        `INSERT INTO public.cash_sites(address,latitude,longitude)
      VALUES($1,$2,$3) RETURNING *`,
        [label(body.address), ...location(body)],
      )
    ).rows[0];
  }

  // Record a completed physical movement. Both balances and its receipt commit together.
  transfer(body, admin) {
    const from = uuid(body.from_site_id);
    const to = uuid(body.to_site_id);
    const value = amount(body.amount);
    requireValue(from !== to, 'choose two different warehouses');
    return withTransaction(this.pg, async (db) => {
      const { rows } = await db.query(
        'SELECT id, available FROM public.cash_sites WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',
        [from, to],
      );
      requireValue(rows.length === 2, 'unknown warehouse', 404);
      requireValue(rows.find(s => s.id === from).available >= value, 'insufficient USD stock', 409);
      requireValue(rows.find(s => s.id === to).available <= 2147483647 - value, 'capacity exceeded', 409);
      const receipt = await db.query(
        `INSERT INTO public.cash_transfers(reference,from_site_id,to_site_id,amount,recorded_by)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,
        [label(body.reference), from, to, value, admin],
      );
      requireValue(receipt.rows.length, 'duplicate transfer', 409);
      const balances = await db.query(
        `UPDATE public.cash_sites SET available=available + CASE WHEN id=$1 THEN -$3::int ELSE $3::int END
         WHERE id IN ($1,$2) RETURNING id,available`,
        [from, to, value],
      );
      return { transfer: receipt.rows[0], sites: balances.rows };
    });
  }

  request(buyer, body) {
    const receiver = body.receiver_id === undefined ? buyer : uuid(body.receiver_id);
    return withTransaction(this.pg, async (db) => {
      await participants(db, buyer, receiver);
      return (
        await db.query(
          `INSERT INTO public.cash_orders(buyer,receiver,amount,latitude,longitude)
        VALUES($1,$2,$3,$4,$5) RETURNING *`,
          [buyer, receiver, amount(body.amount), ...location(body)],
        )
      ).rows[0];
    });
  }

  list(user, offset) { return this.#orders(uuid(user), offset); }

  queue(offset) { return this.#orders(null, offset); }

  async #orders(user, offset = 0) {
    requireValue(Number.isSafeInteger(offset) && offset >= 0);
    const admin = user === null;
    const { rows } = await this.pg.query(
      `SELECT ${
        admin
          ? 'o.*, u.first_name,u.last_name,right(u.national_id,4) AS id_suffix'
          : 'o.id,o.buyer,o.receiver,o.amount,o.status,o.created_at'
      },
      (SELECT coalesce(json_agg(json_build_object('id',p.id,'address',s.address,'site_id',s.id,
        'amount',p.amount,'released_at',p.released_at,'buyer_verified',p.buyer_verified,
        'receiver_verified',p.receiver_verified)), '[]') FROM public.cash_pickups p
        JOIN public.cash_sites s ON s.id=p.site_id WHERE p.order_id=o.id) AS pickups
      FROM public.cash_orders o ${
        admin
          ? 'JOIN exchange.users u ON u.id=o.receiver'
          : "WHERE o.buyer=$2 OR (o.receiver=$2 AND o.decided_by IS NOT NULL AND o.status<>'rejected')"
      }
      ORDER BY o.created_at DESC,o.id LIMIT 50 OFFSET $1`,
      admin ? [offset] : [offset, uuid(user)],
    );
    if (!admin) return { orders: rows };
    const sites = (await this.pg.query('SELECT * FROM public.cash_sites ORDER BY id')).rows;
    for (const order of rows) if (order.status === 'pending') order.plan = allocate(order, sites);
    return { orders: rows, sites };
  }

  // Reserved for a future trusted verification service. Never accept this flag from HTTP.
  autoApproveVerified(id, checks) {
    return this.#decide(id, { ...checks, action: 'approve' }, 'system:cash', true);
  }

  decide(id, body, admin) {
    return this.#decide(id, body, admin, false);
  }

  #decide(id, body, admin, automatic) {
    return withTransaction(this.pg, async (db) => {
      const {
        rows: [order],
      } = await db.query('SELECT * FROM public.cash_orders WHERE id=$1 FOR UPDATE', [uuid(id)]);
      requireValue(order, 'unknown order', 404);
      if (body.action === 'cancel') {
        requireValue(order.status === 'approved', 'order cannot be cancelled', 409);
        const { rows } = await db.query(
          'SELECT * FROM public.cash_pickups WHERE order_id=$1 ORDER BY site_id',
          [id],
        );
        requireValue(
          rows.every((p) => !p.released_at),
          'already partially released',
          409,
        );
        for (const p of rows)
          await db.query('UPDATE public.cash_sites SET available=available+$2 WHERE id=$1', [
            p.site_id,
            p.amount,
          ]);
        return (
          await db.query(
            `UPDATE public.cash_orders SET status='cancelled',cancelled_by=$2,
          cancelled_at=now() WHERE id=$1 RETURNING *`,
            [id, admin],
          )
        ).rows[0];
      }
      requireValue(order.status === 'pending', 'order already reviewed', 409);
      const approve = body.action === 'approve';
      requireValue(approve || body.action === 'reject');
      if (approve) {
        requireValue(body.identity_checked === true && body.payment_checked === true);
        await participants(db, order.buyer, order.receiver);
        if (automatic && order.amount >= this.autoApprovalLimit) return order;
        const site = automatic
          ? allocate(order, (await db.query('SELECT * FROM public.cash_sites ORDER BY id FOR UPDATE')).rows)?.site_id
          : uuid(body.site_id);
        const reserved = await db.query(
          `UPDATE public.cash_sites SET available=available-$2
           WHERE id=$1 AND available >= $2 RETURNING id`,
          [site, order.amount],
        );
        if (automatic && !reserved.rows.length) return order;
        requireValue(reserved.rows.length, 'insufficient USD stock at selected warehouse', 409);
        await db.query('INSERT INTO public.cash_pickups(order_id,site_id,amount) VALUES($1,$2,$3)', [
          id, site, order.amount,
        ]);
      }
      return (
        await db.query(
          `UPDATE public.cash_orders SET status=$2,decided_by=$3,decided_at=now(),
        payment_reference=$4 WHERE id=$1 RETURNING *`,
          [id, approve ? 'approved' : 'rejected', admin, approve ? label(body.payment_reference) : null],
        )
      ).rows[0];
    }).catch((err) => {
      if (err.code === '23505') throw httpError(409, 'duplicate payment reference');
      throw err;
    });
  }

  async pickup(db, id, user) {
    const {
      rows: [p],
    } = await db.query(
      `SELECT p.*,o.buyer,o.receiver,o.decided_by
      FROM public.cash_orders o JOIN public.cash_pickups p ON p.order_id=o.id
      WHERE p.id=$1 AND o.status='approved' AND p.released_at IS NULL
      FOR UPDATE OF o,p`,
      [uuid(id)],
    );
    requireValue(p && (!user || [p.buyer, p.receiver].includes(user)), 'pickup unavailable', 404);
    const people = await participants(db, p.buyer, p.receiver);
    return { p, people };
  }

  async challenge(id, user, ip, otp) {
    const { p, people } = await withTransaction(this.pg, (db) => this.pickup(db, id, uuid(user)));
    return otp.send(
      people.find((r) => r.id === user),
      ip,
      p,
    );
  }

  async confirm(id, user, body, otp) {
    const error = await withTransaction(this.pg, async (db) => {
      const { p, people } = await this.pickup(db, id, uuid(user));
      const failure = await otp.verify(
        db,
        people.find((r) => r.id === user),
        body.code,
        p,
        body.authenticator_code,
      );
      if (failure) return failure; // Commit failed attempts.
      const column = user === p.buyer ? 'buyer_verified' : 'receiver_verified';
      await db.query(`UPDATE public.cash_pickups SET ${column}=clock_timestamp() WHERE id=$1`, [id]);
    });
    if (error) throw httpError(400, 'pickup verification failed', { code: error });
    return { verified: true };
  }

  release(id, body, admin) {
    return withTransaction(this.pg, async (db) => {
      const { p, people } = await this.pickup(db, id);
      requireValue(admin !== p.decided_by, 'a second operator is required', 403);
      requireValue(
        body.identity_checked === true &&
          uuid(body.site_id) === p.site_id &&
          body.national_id === people.find((r) => r.id === p.receiver).national_id,
        'pickup location or identity mismatch',
        403,
      );
      const result = await db.query(
        `UPDATE public.cash_pickups SET released_by=$2,released_at=clock_timestamp()
        WHERE id=$1 AND buyer_verified > clock_timestamp()-interval '5 minutes'
        AND ($3 OR receiver_verified > clock_timestamp()-interval '5 minutes') RETURNING *`,
        [id, admin, p.buyer === p.receiver],
      );
      requireValue(result.rows.length, 'fresh pickup confirmations required', 409);
      await db.query(
        `UPDATE public.cash_orders SET status='completed' WHERE id=$1 AND NOT EXISTS
        (SELECT FROM public.cash_pickups WHERE order_id=$1 AND released_at IS NULL)`,
        [p.order_id],
      );
      return result.rows[0];
    });
  }
}
