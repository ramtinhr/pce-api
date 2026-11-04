import { FinancialRequests, requestKey } from '../../shared/services/financialRequests.js';
// Admin review of the Mini App's shared withdrawal records. All reservation
// changes and review history commit with the locked request, including edits.
import { Where } from '../../shared/infrastructure/db.js';
import { httpError } from '../../shared/domain/errors.js';
import { isUUID } from '../../shared/infrastructure/exchange.js';
import { normalizeIban } from '../../shared/services/bankAccounts.js';

export const STATUSES = ['pending', 'processing', 'paid', 'rejected', 'cancelled'];
const NETWORKS = { USDT: ['TRC20', 'ERC20', 'BEP20'], USDC: ['ERC20', 'BEP20'], BTC: ['BTC'], ETH: ['ERC20'], BNB: ['BEP20'], TRX: ['TRC20'], SOL: ['SOL'], XRP: ['XRP'], DOGE: ['DOGE'], ADA: ['ADA'], SHIB: ['ERC20'] };
const columns = `w.*, trim_scale(w.amount)::text AS amount, w.updated_at::text AS revision`;
const text = (value, max, required = false) => {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) throw httpError(400, 'invalid text field');
  return value.trim();
};

export class Withdrawals {
  constructor(pg) { this.pg = pg; this.requests=new FinancialRequests(pg); }
  async ready() {
    const { rows } = await this.pg.query("SELECT to_regclass('public.miniapp_withdrawals') AS withdrawals");
    if (!rows[0]?.withdrawals) throw httpError(503, 'Mini App withdrawals are not initialized');
    this.preparing ??= this.pg.query(`CREATE TABLE IF NOT EXISTS public.marketbot_withdrawal_reviews (
      id BIGSERIAL PRIMARY KEY, withdrawal_id UUID NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, reason TEXT NOT NULL, before_record JSONB NOT NULL,
      after_record JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`).catch(err => { this.preparing = null; throw err; });
    await this.preparing;
  }
  async list(q = {}) {
    await this.ready();
    const page = /^\d+$/.test(String(q.page ?? '1')) ? Math.max(1, Math.min(1000000, Number(q.page ?? 1))) : 1;
    const pageSize = [10, 25, 50, 100].includes(Number(q.page_size)) ? Number(q.page_size) : 25;
    const where = new Where();
    if (q.status) {
      if (!STATUSES.includes(q.status)) throw httpError(400, 'invalid withdrawal status');
      where.add('w.status = ?', q.status);
    }
    if (q.q) where.add('(w.id::text ILIKE ? OR w.exchange_user_id::text ILIKE ? OR w.destination ILIKE ? OR w.beneficiary_name ILIKE ?)', ...Array(4).fill(`%${text(q.q, 128)}%`));
    const count = await this.pg.query(`SELECT count(*)::int AS total FROM public.miniapp_withdrawals w ${where.sql}`, where.params);
    const total = count.rows[0].total;
    const { rows } = await this.pg.query(`SELECT ${columns} FROM public.miniapp_withdrawals w ${where.sql} ORDER BY w.created_at DESC, w.id LIMIT ${where.bind(pageSize)} OFFSET ${where.bind((page - 1) * pageSize)}`, where.params);
    return { withdrawals: rows, networks: NETWORKS, page, page_size: pageSize, total, total_pages: Math.ceil(total / pageSize) };
  }
  async movement(c, w, amount, kind, actor, reason) {
    // Amounts stay decimal strings. Conditional SQL prevents overspending.
    const freeze = kind === 'freeze';
    const debit = kind === 'debit';
    const { rows } = await c.query(`UPDATE exchange.wallets SET
      available = available ${freeze ? '-' : '+'} $3::numeric * ${debit ? '0' : '1'},
      frozen = frozen ${freeze ? '+' : '-'} $3::numeric, updated_at = now()
      WHERE user_id = $1 AND asset = $2 AND status <> 'closed'
      AND ${freeze ? 'available' : 'frozen'} >= $3::numeric
      RETURNING id, available::text, frozen::text, locked::text`, [w.exchange_user_id, w.asset, amount]);
    if (!rows.length) throw httpError(409, 'wallet unavailable or insufficient funds');
    const wallet = rows[0];
    await c.query(`INSERT INTO exchange.wallet_entries
      (wallet_id, user_id, asset, kind, amount, available_delta, frozen_delta, locked_delta,
       available_after, frozen_after, locked_after, reference_type, reference_id, reason, actor, details)
      VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,'withdrawal',$11,$12,$13,$14)`,
    [wallet.id, w.exchange_user_id, w.asset, kind, amount, debit ? '0' : freeze ? `-${amount}` : amount,
      freeze ? amount : `-${amount}`, wallet.available, wallet.frozen, wallet.locked, w.id, reason, actor,
      JSON.stringify(debit ? { source: 'frozen' } : {})]);
  }
  async review(id, action, body, actor, key) {
    requestKey(key);
    if (!isUUID(id)) throw httpError(400, 'invalid withdrawal id');
    if (!['edit', 'approve', 'reject', 'paid'].includes(action)) throw httpError(400, 'invalid review action');
    const allowed = new Set(['revision', 'reason', ...(action === 'edit' ? ['amount', 'destination', 'network', 'beneficiary_name', 'note'] : [])]);
    if (!body || Object.keys(body).some(k => !allowed.has(k))) throw httpError(400, 'unknown withdrawal field');
    const revision = text(body.revision, 100, true);
    const reason = text(body.reason, 1000, true);
    await this.ready();
    const outcome=await this.requests.atomic(key,'withdrawal.review',{id,action,body,actor},async c => {
      const { rows } = await c.query(`SELECT ${columns} FROM public.miniapp_withdrawals w WHERE id = $1 FOR UPDATE`, [id]);
      const w = rows[0];
      if (!w) throw httpError(404, 'withdrawal not found');
      const hold=(await c.query(`SELECT r.id FROM public.marketbot_wallet_reservations r JOIN exchange.wallets b ON b.id=r.wallet_id
        WHERE b.user_id=$1 AND b.asset=$2 AND r.purpose='withdrawal' AND r.reference_id=$3 AND r.remaining_amount=$4::numeric`,
        [w.exchange_user_id,w.asset,w.id,w.amount])).rows[0];
      if(!hold && ['pending','processing'].includes(w.status)) throw httpError(409,'withdrawal reservation missing or inconsistent; reconcile before review');
      if (w.revision !== revision) throw httpError(409, 'withdrawal changed; refresh and review it again');
      if (action === 'paid' ? w.status !== 'processing' : action === 'reject' ? !['pending', 'processing'].includes(w.status) : w.status !== 'pending') throw httpError(409, 'withdrawal is no longer eligible for this action');
      if (action === 'edit') {
        const amount = body.amount === undefined ? w.amount : text(body.amount, 24, true);
        if (!/^\d{1,15}(\.\d{1,8})?$/.test(amount) || !/[1-9]/.test(amount) || (w.asset === 'IRT' && !/^\d+$/.test(amount))) throw httpError(400, 'invalid amount');
        const network = w.asset === 'IRT' ? null : text(body.network ?? w.network, 20, true).toUpperCase();
        if (w.asset !== 'IRT' && !NETWORKS[w.asset]?.includes(network)) throw httpError(400, 'invalid network');
        let destination = text(body.destination ?? w.destination, 128, true);
        if (w.asset === 'IRT') {
          destination = normalizeIban(destination);
          if (!destination) throw httpError(400, 'invalid Iranian IBAN');
        } else if (!/^[A-Za-z0-9:_-]{20,128}$/.test(destination)) throw httpError(400, 'invalid destination address');
        const beneficiary = text(body.beneficiary_name ?? w.beneficiary_name ?? '', 120);
        if (w.asset === 'IRT' && !beneficiary) throw httpError(400, 'beneficiary name is required');
        const delta = (await c.query('SELECT ($1::numeric - $2::numeric)::text AS delta, $1::numeric > $2::numeric AS increase', [amount, w.amount])).rows[0];
        if (/[1-9]/.test(delta.delta)) await this.movement(c, w, delta.delta.replace(/^-/, ''), delta.increase ? 'freeze' : 'unfreeze', actor, reason);
        // Edited bank details are a snapshot, no longer a saved account selection.
        await c.query(`UPDATE public.miniapp_withdrawals SET amount=$2, destination=$3, network=$4,
          beneficiary_name=$5, note=$6, bank_account_id=CASE WHEN $7 THEN NULL ELSE bank_account_id END,
          recipient_type=CASE WHEN $7 AND asset='IRT' THEN 'other' ELSE recipient_type END,
          updated_at=clock_timestamp() WHERE id=$1`, [id, amount, destination, network, beneficiary || null, text(body.note ?? w.note ?? '', 1000), destination !== w.destination || beneficiary !== (w.beneficiary_name ?? '')]);
      } else {
        if (action !== 'approve') await this.movement(c, w, w.amount, action === 'paid' ? 'debit' : 'unfreeze', actor, reason);
        await c.query('UPDATE public.miniapp_withdrawals SET status=$2, note=$3, updated_at=clock_timestamp() WHERE id=$1', [id, { approve: 'processing', reject: 'rejected', paid: 'paid' }[action], reason]);
      }
      const updated = (await c.query(`SELECT ${columns} FROM public.miniapp_withdrawals w WHERE id=$1`, [id])).rows[0];
      await c.query(`INSERT INTO public.marketbot_withdrawal_reviews (withdrawal_id, actor, action, reason, before_record, after_record)
        VALUES ($1,$2,$3,$4,$5,$6)`, [id, actor, action, reason, JSON.stringify(w), JSON.stringify(updated)]);
      return updated;
    });
    return outcome.result;
  }
}
