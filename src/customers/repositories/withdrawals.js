import { withTransaction } from '../../shared/infrastructure/db.js';
import { httpError } from '../domain/errors.js';

const COLUMNS = 'id,asset,trim_scale(platform_fee)::text AS platform_fee,trim_scale(amount)::text AS amount,network,destination,beneficiary_name,bank_account_id,recipient_type,status,note,created_at,updated_at';

export class CustomerWithdrawalRepository {
  constructor(pg) { this.pg = pg; }
  transaction(work) { return withTransaction(this.pg, work); }
  async activeCustomer(client, customer) {
    const user = (await client.query('SELECT status,phone FROM exchange.users WHERE id=$1 FOR SHARE', [customer.id])).rows[0];
    if (!user || user.status !== 'active' || user.phone !== customer.phone)
      throw httpError(403,'blocked','customer account is not active or phone changed');
  }
  async bankAccount(client, customer, id) {
    return (await client.query(`SELECT iban,holder_name FROM public.marketbot_bank_accounts
      WHERE id=$1 AND exchange_user_id=$2 AND archived_at IS NULL FOR SHARE`, [id,customer.id])).rows[0];
  }
  async requireActiveWallet(client, customer) {
    const wallet = (await client.query("SELECT status FROM exchange.wallets WHERE user_id=$1 AND asset='IRT' FOR UPDATE", [customer.id])).rows[0];
    if (wallet?.status !== 'active') throw httpError(409,'wallet_unavailable','IRT wallet is not active');
  }
  async list(userId) {
    return (await this.pg.query(`SELECT ${COLUMNS} FROM public.miniapp_withdrawals
      WHERE exchange_user_id=$1 ORDER BY created_at DESC,id LIMIT 100`, [userId])).rows;
  }
  async find(client, userId, id) {
    return (await client.query(`SELECT ${COLUMNS},exchange_user_id FROM public.miniapp_withdrawals
      WHERE id=$1 AND exchange_user_id=$2 FOR UPDATE`, [id,userId])).rows[0];
  }
  async create(client, userId, id, request) {
    const { amount, destination, beneficiary_name, bank_account_id, recipient_type } = request;
    return (await client.query(`INSERT INTO public.miniapp_withdrawals
      (id,exchange_user_id,asset,amount,destination,beneficiary_name,bank_account_id,recipient_type)
      VALUES($1,$2,'IRT',$3,$4,$5,$6,$7) RETURNING ${COLUMNS}`,
    [id,userId,amount,destination,beneficiary_name,bank_account_id,recipient_type])).rows[0];
  }
  async cancel(client, id) {
    return (await client.query(`UPDATE public.miniapp_withdrawals SET status='cancelled',updated_at=clock_timestamp()
      WHERE id=$1 RETURNING ${COLUMNS}`, [id])).rows[0];
  }
}
