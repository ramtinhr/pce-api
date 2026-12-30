import { withTransaction } from '../infrastructure/db.js';
import { httpError } from '../domain/errors.js';
import { allocate, amount, location, participants, requireValue, uuid } from './cash.js';

const fields = `s.id,s.amount,s.asset,s.status,s.created_at,s.site_id,s.expires_at,s.verified_at,
  trim_scale(s.rate)::text rate,trim_scale(s.gross)::text gross,trim_scale(s.fee)::text fee,
  trim_scale(s.net)::text net,s.settled_at,s.receipt`;

async function lock(db, id, user) {
  const {
    rows: [sale],
  } = await db.query(
    `SELECT *, expires_at>clock_timestamp() AS valid,
    verified_at>clock_timestamp()-interval '5 minutes' AS confirmed FROM public.cash_sales WHERE id=$1
    AND ($2::uuid IS NULL OR user_id=$2) FOR UPDATE`,
    [uuid(id), user],
  );
  requireValue(sale, 'sale not found', 404);
  return sale;
}

async function pricing(db, sale, rate) {
  const {
    rows: [price],
  } = await db.query(
    `WITH quote AS (SELECT $3::numeric * $4::integer AS gross)
    SELECT gross::text, trunc(gross*fee_bps*0.0001, CASE WHEN $2='IRT' THEN 0 ELSE 8 END)::text fee
    FROM quote,public.marketbot_account_policy($1,'deposit',$2)
    WHERE enabled AND gross < 1000000000000000
      AND gross <= least(per_transaction,daily_remaining,monthly_remaining,999999999999999)`,
    [sale.user_id, sale.asset, rate, sale.amount],
  );
  requireValue(price, 'deposit disabled or limit exceeded', 409);
  return price;
}

export class CashSales {
  constructor(pg, wallets) {
    this.pg = pg;
    this.wallets = wallets;
  }

  list(user, offset) {
    return this.#list(uuid(user), offset);
  }
  queue(offset) {
    return this.#list(null, offset);
  }

  async #list(user, offset = 0) {
    requireValue(Number.isSafeInteger(offset) && offset >= 0);
    const { rows: sales } = await this.pg.query(
      `SELECT ${fields},w.address
      ${user ? '' : ',s.latitude,s.longitude,s.user_id,s.reviewed_by,s.settled_by,u.first_name,u.last_name,right(u.national_id,4) id_suffix'}
      FROM public.cash_sales s JOIN exchange.users u ON u.id=s.user_id
      LEFT JOIN public.cash_sites w ON w.id=s.site_id
      WHERE ($1::uuid IS NULL OR s.user_id=$1) ORDER BY s.created_at DESC,s.id LIMIT 50 OFFSET $2`,
      [user, offset],
    );
    if (user) return { sales };
    const { rows: sites } = await this.pg.query('SELECT * FROM public.cash_sites ORDER BY id');
    for (const sale of sales)
      if (sale.status === 'pending') sale.suggested_site = allocate({ ...sale, amount: 0 }, sites)?.site_id;
    return { sales, sites };
  }

  request(user, body, key) {
    const values = [uuid(user), uuid(key), amount(body.amount), body.asset, ...location(body)];
    requireValue(['IRT', 'USD', 'USDT'].includes(body.asset), 'unsupported wallet');
    return withTransaction(this.pg, async (db) => {
      await participants(db, user, user);
      const {
        rows: [sale],
      } = await db.query(
        `INSERT INTO public.cash_sales AS s
       (user_id,request_key,amount,asset,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(user_id,request_key) DO UPDATE SET request_key=s.request_key
       WHERE (s.amount,s.asset,s.latitude,s.longitude)=(excluded.amount,excluded.asset,excluded.latitude,excluded.longitude)
       RETURNING ${fields}`,
        values,
      );
      requireValue(sale, 'request key already used', 409);
      return sale;
    });
  }

  cancel(user, id) {
    return withTransaction(this.pg, async (db) => {
      const sale = await lock(db, id, uuid(user));
      requireValue(
        ['pending', 'quoted'].includes(sale.status) && !(sale.valid && sale.confirmed),
        'sale closed or handover in progress',
        409,
      );
      await db.query("UPDATE public.cash_sales SET status='cancelled' WHERE id=$1", [id]);
      return { status: 'cancelled' };
    });
  }

  review(id, body, admin) {
    return withTransaction(this.pg, async (db) => {
      const sale = await lock(db, id, null);
      if (body.action === 'reject') {
        requireValue(
          ['pending', 'quoted'].includes(sale.status) && !(sale.valid && sale.confirmed),
          'sale closed or handover in progress',
          409,
        );
        await db.query(
          `UPDATE public.cash_sales SET status='rejected',rejected_by=$2,rejected_at=now() WHERE id=$1`,
          [id, admin],
        );
        return { status: 'rejected' };
      }
      requireValue(sale.status === 'pending', 'already reviewed', 409);
      requireValue(body.action === 'quote' && body.identity_checked === true);
      await participants(db, sale.user_id, sale.user_id);
      const rate = body.rate;
      requireValue(
        typeof rate === 'string' &&
          /^\d{1,15}(\.\d{1,4})?$/.test(rate) &&
          Number(rate) > 0 &&
          (sale.asset !== 'USD' || rate === '1') &&
          (sale.asset !== 'IRT' || !rate.includes('.')),
        'invalid exchange rate',
      );
      const site = await db.query('SELECT id FROM public.cash_sites WHERE id=$1', [uuid(body.site_id)]);
      requireValue(site.rows.length, 'unknown warehouse');
      const { gross, fee } = await pricing(db, sale, rate);
      return (
        await db.query(
          `UPDATE public.cash_sales AS s SET status='quoted',site_id=$2,rate=$3,
        gross=$4,fee=$5,reviewed_by=$6,reviewed_at=now(),expires_at=now()+interval '24 hours'
        WHERE id=$1 RETURNING ${fields}`,
          [id, body.site_id, rate, gross, fee, admin],
        )
      ).rows[0];
    });
  }

  async #challenge(db, id, user) {
    const sale = await lock(db, id, uuid(user));
    requireValue(sale.status === 'quoted' && sale.valid, 'quote unavailable', 409);
    const [seller] = await participants(db, user, user);
    return { sale, seller };
  }

  async send(id, user, ip, otp) {
    const { sale, seller } = await withTransaction(this.pg, (db) => this.#challenge(db, id, user));
    return otp.send(seller, ip, sale);
  }

  async confirm(id, user, body, otp) {
    const failure = await withTransaction(this.pg, async (db) => {
      const { sale, seller } = await this.#challenge(db, id, user);
      requireValue(body.accept_quote === true, 'quote acceptance required');
      const error = await otp.verify(db, seller, body.code, sale, body.authenticator_code);
      if (error) return error;
      await db.query('UPDATE public.cash_sales SET verified_at=clock_timestamp() WHERE id=$1', [id]);
    });
    if (failure) throw httpError(400, 'sale code verification failed', { code: failure });
    return { verified: true };
  }

  async checkIntake(db, intake, nationalId) {
    const sale = await lock(db, intake.sale_id, null);
    requireValue(
      sale.status === 'quoted' && sale.site_id === intake.site_id && sale.amount === intake.amount,
      'confirm location and full count',
      409,
    );
    requireValue(sale.reviewed_by !== intake.keeper, 'a second operator is required', 403);
    requireValue(sale.valid && sale.confirmed, 'expired quote or missing fresh verification', 409);
    const [seller] = await participants(db, sale.user_id, sale.user_id);
    requireValue(seller.national_id === nationalId, 'identity mismatch', 403);
  }

  // The intake service holds the receipt lock and posts the physical ledger in this transaction.
  async postSale(db, intake, admin) {
    const sale = await lock(db, intake.sale_id, null);
    requireValue(
      sale.status === 'quoted' && sale.site_id === intake.site_id && sale.amount === intake.amount,
      'sale unavailable',
      409,
    );
    requireValue(admin !== sale.reviewed_by, 'another operator must approve this quote', 403);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('funding:'||$1::text,0))", [sale.user_id]);
    await participants(db, sale.user_id, sale.user_id);
    const { fee } = await pricing(db, sale, sale.rate);
    await this.wallets.creditCashSale(db, sale, admin);
    const result = await db.query(
      `UPDATE public.cash_sales SET status='settled',receipt=$2,
        settled_by=$3,settled_at=clock_timestamp() WHERE id=$1 AND expires_at>clock_timestamp()
        AND verified_at>clock_timestamp()-interval '5 minutes' AND fee=$4 RETURNING id`,
      [sale.id, intake.reference, admin, fee],
    );
    requireValue(result.rows.length, 'expired quote, changed fee or missing fresh verification', 409);
  }
}
