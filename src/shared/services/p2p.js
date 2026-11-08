import { reserveWithEngine } from '../infrastructure/p2pEngine.js';
import { withTransaction } from '../infrastructure/db.js';
import { FinancialRequests } from './financialRequests.js';
import { isUUID } from '../infrastructure/exchange.js';

import { httpError as apiError, exchangeDbError } from '../domain/errors.js';
const httpError = (status, code, message) => apiError(status, message, { code });
const asciiAmount = raw => {
  if (typeof raw !== 'string') return null;
  const value=raw.replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c))).replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:٬\d{3})+)$/.test(value)) return null;
  const clean=value.replace(/[,٬]/g,'');
  return /^\d{1,15}$/.test(clean) && BigInt(clean)>0n ? BigInt(clean).toString() : null;
};
const units = value => { const [w,f='']=value.split('.'); return BigInt(w)*10n**18n+BigInt(f.padEnd(18,'0')); };
const decimal = value => { const w=value/(10n**18n), f=(value%(10n**18n)).toString().padStart(18,'0').replace(/0+$/,''); return `${w}${f ? '.'+f : ''}`; };


const columns = 'id, offer_id, payer_id, receiver_id, amount::text, description, status, expires_at, receipt, receipt_reference, confirmation_due_at, reviewed_by, review_reason, created_at';
export function receiptBody(body) {
  const receipt = body?.receipt;
  const reference = typeof body?.reference === 'string' ? body.reference.trim() : '';
  if (typeof receipt !== 'string' || receipt.length > 720000 ||
      !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(receipt) || !reference || reference.length > 120) {
    throw httpError(400, 'invalid_receipt', 'a receipt image and bank reference (up to 120 characters) are required');
  }
  return { receipt, reference };
}

/** Uses the Mini App tables, miniapp_rial advisory lock, and shared
 * miniapp_p2p_resolve function. Keep reservation/receipt behavior compatible
 * with marketbot-miniapp/server/src/p2p.js.
 * Reservations allocate an entire offer exclusively, even for a partial fill.
 * Expiry only releases unpaid reservations. Uploaded receipts never auto-settle. */
export class P2P {
  constructor(pg) { this.pg = pg; this.requests = new FinancialRequests(pg); }
  async lock(c) {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('miniapp_rial'))");
    await this.sweep(c);
  }
  market(userId) {
    return this.run(async c => ({ orders: (await c.query(`SELECT o.id,
      trim_scale(o.amount-o.filled_amount)::text AS remaining, o.created_at
      FROM miniapp_rial_offers o
      WHERE o.method='p2p' AND o.side='want' AND o.status IN ('open','partial')
        AND o.amount>o.filled_amount AND o.held>=o.amount-o.filled_amount AND o.exchange_user_id<>$1
        AND NOT EXISTS (SELECT 1 FROM miniapp_p2p_payments p WHERE p.offer_id=o.id
          AND p.status='reserved')
      ORDER BY o.seq DESC LIMIT 100`, [userId])).rows }));
  }
  orders(userId) {
    return this.run(async c => ({ orders: (await c.query(`SELECT id,trim_scale(amount)::text AS amount,
      trim_scale(amount-filled_amount)::text AS remaining,trim_scale(held)::text AS held,description,status,created_at
      FROM miniapp_rial_offers WHERE exchange_user_id=$1 AND method='p2p' ORDER BY created_at DESC LIMIT 100`,[userId])).rows }));
  }
  place(userId, body, key) {
    const amount=asciiAmount(body?.amount);
    const description=typeof body?.description==='string' ? body.description.replace(/\s+/g,' ').trim() : '';
    if (!amount) throw httpError(400,'invalid_amount','positive whole Toman required');
    if (!description || [...description].length>120) throw httpError(400,'invalid_description','payment instructions (up to 120 characters) are required');
    return this.requests.atomic(key,'p2p.place',{userId,amount,description},async c=>{
      await this.lock(c);
      const user=(await c.query('SELECT status FROM exchange.users WHERE id=$1 FOR SHARE',[userId])).rows[0];
      if (!user || user.status!=='active') throw httpError(409,'user_inactive','active exchange account required');
      const order=(await c.query(`INSERT INTO miniapp_rial_offers(exchange_user_id,side,amount,held,method,description)
        VALUES($1,'want',$2,$2,'p2p',$3) RETURNING id,trim_scale(amount)::text AS amount,trim_scale(amount)::text AS remaining,description,status,created_at`,[userId,amount,description])).rows[0];
      await this.movement(c,userId,amount,order.id,'freeze');
      return {order};
    }).then(o=>o.result);
  }
  async movement(c,userId,amount,orderId,kind) {
    const freeze=kind==='freeze';
    const w=(await c.query(`UPDATE exchange.wallets SET available=available${freeze?'-':'+'}$2,
      frozen=frozen${freeze?'+':'-'}$2,updated_at=clock_timestamp() WHERE user_id=$1 AND asset='IRT'
      AND ${freeze ? "status='active' AND available>=$2" : "status<>'closed' AND frozen>=$2"} RETURNING *`,[userId,amount])).rows[0];
    if (!w) throw httpError(409,'insufficient_balance','insufficient active IRT balance');
    await c.query(`INSERT INTO exchange.wallet_entries(wallet_id,user_id,asset,kind,amount,available_delta,frozen_delta,
      locked_delta,available_after,frozen_after,locked_after,reference_type,reference_id,reason,actor)
      VALUES($1,$2,'IRT',$3,$4,$5,$6,0,$7,$8,$9,'rial_order',$10,'P2P receive request',$11)`,
      [w.id,userId,kind,amount,freeze?'-'+amount:amount,freeze?amount:'-'+amount,w.available,w.frozen,w.locked,orderId,`customer:${userId}`]);
  }
  cancel(userId,id) {
    if (!isUUID(id)) throw httpError(400,'bad_request','invalid order id');
    return this.run(async c=>{
      const o=(await c.query("SELECT * FROM miniapp_rial_offers WHERE id=$1 AND exchange_user_id=$2 AND method='p2p' FOR UPDATE",[id,userId])).rows[0];
      if (!o) throw httpError(404,'not_found','request not found');
      if (o.status==='cancelled') return {ok:true};
      if (!['open','partial'].includes(o.status)) throw httpError(409,'order_closed','request closed');
      const pending=(await c.query("SELECT 1 FROM miniapp_p2p_payments WHERE offer_id=$1 AND status IN ('reserved','awaiting_confirmation','admin_review') LIMIT 1",[id])).rows;
      if (pending.length) throw httpError(409,'payment_pending','resolve pending payments before cancelling');
      if (units(o.held)>0n) await this.movement(c,userId,decimal(units(o.held)),id,'unfreeze');
      await c.query("UPDATE miniapp_rial_offers SET status='cancelled',held=0,updated_at=clock_timestamp() WHERE id=$1",[id]);
      return {ok:true};
    });
  }
  async run(fn) {
    try { return await withTransaction(this.pg, async c => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('miniapp_rial'))");
      await this.sweep(c);
      return fn(c);
    }); } catch (e) { throw exchangeDbError(e); }
  }
  async sweep(c) {
    const expired = await c.query("UPDATE miniapp_p2p_payments SET status='expired',updated_at=clock_timestamp() WHERE status='reserved' AND expires_at<=clock_timestamp() RETURNING offer_id,amount::text");
    for (const p of expired.rows) {
      await c.query(`UPDATE miniapp_rial_offers SET filled_amount=filled_amount-$2,
        status=CASE WHEN filled_amount-$2=0 THEN 'open' ELSE 'partial' END,updated_at=clock_timestamp() WHERE id=$1`, [p.offer_id,p.amount]);
    }
    await c.query("UPDATE miniapp_p2p_payments SET status='admin_review',updated_at=clock_timestamp() WHERE status='awaiting_confirmation' AND confirmation_due_at<=clock_timestamp()");
  }
  maintain() { return this.run(async () => {}); }
  list(userId) {
    return this.run(async c => ({ payments: (await c.query(`SELECT ${columns} FROM miniapp_p2p_payments
      WHERE payer_id=$1 OR receiver_id=$1 ORDER BY created_at DESC LIMIT 100`, [userId])).rows.map(p => ({
        ...p, role: p.payer_id === userId ? 'payer' : 'receiver', payer_id: undefined, receiver_id: undefined,
      })) }));
  }
  reserve(userId, body) {
    const amount = asciiAmount(body?.amount);
    if (!amount || !/^\d+$/.test(amount)) throw httpError(400,'invalid_amount','positive whole Toman required');
    if (body?.offer_id && !isUUID(body.offer_id)) throw httpError(400,'bad_request','invalid offer id');
    return reserveWithEngine(this.pg,userId,amount,body?.offer_id || null)
      .catch(e => { throw exchangeDbError(e); });
  }

  receipt(userId, id, body) {
    if (!isUUID(id)) throw httpError(400,'bad_request','invalid payment id');
    const { receipt, reference } = receiptBody(body);
    return this.run(async c => {
      const p = (await c.query('SELECT * FROM miniapp_p2p_payments WHERE id=$1 AND payer_id=$2 FOR UPDATE',[id,userId])).rows[0];
      if (!p) throw httpError(404,'not_found','payment not found');
      if (p.status === 'awaiting_confirmation' && p.receipt === receipt && p.receipt_reference === reference) return { payment: p };
      if (p.status !== 'reserved') throw httpError(409,'reservation_expired','reservation expired or already submitted');
      return { payment: (await c.query(`UPDATE miniapp_p2p_payments SET receipt=$2,receipt_reference=$3,
        status='awaiting_confirmation',confirmation_due_at=clock_timestamp()+interval '30 minutes',updated_at=clock_timestamp() WHERE id=$1 RETURNING ${columns}`,[id,receipt,reference])).rows[0] };
    });
  }
  confirm(userId, id, dispute = false) {
    if (!isUUID(id)) throw httpError(400,'bad_request','invalid payment id');
    return this.run(async c => {
      const p = (await c.query('SELECT * FROM miniapp_p2p_payments WHERE id=$1 AND receiver_id=$2 FOR UPDATE',[id,userId])).rows[0];
      if (!p) throw httpError(404,'not_found','payment not found');
      if (p.status === 'settled' && !dispute) return { ok: true };
      if (p.status !== 'awaiting_confirmation') throw httpError(409,'payment_pending','payment is no longer awaiting your confirmation');
      if (dispute) await c.query("UPDATE miniapp_p2p_payments SET status='admin_review',updated_at=clock_timestamp() WHERE id=$1",[id]);
      else await c.query("SELECT miniapp_p2p_resolve($1,'settled',$2,'receiver confirmed bank receipt')",[id,`customer:${userId}`]);
      return { ok: true };
    });
  }
}
