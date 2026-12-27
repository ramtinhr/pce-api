import { randomUUID } from 'node:crypto';
import { isUUID } from '../../shared/infrastructure/exchange.js';
import { normalizeIban } from '../../shared/services/bankAccounts.js';
import { withdrawalMovement } from '../../shared/services/withdrawalMovement.js';
import { CustomerWithdrawalRepository } from '../repositories/withdrawals.js';
import { httpError } from '../domain/errors.js';

function normalizeRequest(body, requireCode = true) {
  const allowed = ['asset','amount','network','code','destination','beneficiary_name','recipient_type','bank_account_id'];
  if (requireCode) allowed.push('authenticator_code');
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key)))
    throw httpError(400,'invalid_withdrawal','unknown withdrawal field');
  if (body.asset !== 'IRT' || body.network != null)
    throw httpError(400,'invalid_asset','use the crypto withdrawal API for crypto assets');
  if (typeof body.amount !== 'string' || !/^\d{1,15}$/.test(body.amount) || !/[1-9]/.test(body.amount))
    throw httpError(400,'invalid_amount','amount must be a positive integer string in toman');
  if (requireCode && (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)))
    throw httpError(400,'otp_invalid','a six digit withdrawal code is required');
  if (!['saved','other'].includes(body.recipient_type))
    throw httpError(400,'invalid_recipient','recipient_type must be saved or other');
  const request = { amount: BigInt(body.amount).toString(), recipient_type: body.recipient_type, bank_account_id: null };
  if (body.recipient_type === 'saved') {
    if (!isUUID(body.bank_account_id) || body.destination !== undefined || body.beneficiary_name !== undefined)
      throw httpError(400,'invalid_recipient','select a saved bank account without overriding its details');
    request.bank_account_id = body.bank_account_id;
  } else {
    request.destination = normalizeIban(body.destination);
    request.beneficiary_name = typeof body.beneficiary_name === 'string' ? body.beneficiary_name.trim() : '';
    if (!request.destination || !request.beneficiary_name || request.beneficiary_name.length > 120 || body.bank_account_id != null)
      throw httpError(400,'invalid_recipient','valid Iranian IBAN and beneficiary name are required');
  }
  return request;
}

export class CustomerWithdrawals {
  constructor({ pg, otp, bankAccounts, repository = new CustomerWithdrawalRepository(pg) }) {
    Object.assign(this, { otp, bankAccounts, repository });
  }
  async list(customer) { return { withdrawals: await this.repository.list(customer.id), networks: {} }; }
  async sendCode(customer, ip, body) {
    const request = normalizeRequest(body, false);
    if (request.bank_account_id) await this.bankAccounts.ready();
    await this.repository.transaction(async client => {
      await this.repository.activeCustomer(client, customer);
      await this.resolveRecipient(client, customer, request);
    });
    return this.otp.send(customer, ip, request);
  }
  async resolveRecipient(client, customer, request) {
    if (!request.bank_account_id) return;
    const account = await this.repository.bankAccount(client, customer, request.bank_account_id);
    if (!account) throw httpError(404,'bank_account_not_found','bank account not found');
    request.destination = account.iban;
    request.beneficiary_name = account.holder_name;
  }
  async create(customer, body) {
    const request = normalizeRequest(body);
    // Prepare the existing shared account store before opening the money transaction.
    if (request.bank_account_id) await this.bankAccounts.ready();
    const result = await this.repository.transaction(async client => {
      await this.repository.activeCustomer(client, customer);
      await this.resolveRecipient(client, customer, request);
      const failure = await this.otp.verify(client, customer, body.code, request, body.authenticator_code);
      if (failure) return { failure };
      const withdrawal = await this.repository.create(client, customer.id, randomUUID(), request);
      // Customer withdrawals require an active wallet; admin review can release
      // reservations even if the wallet is subsequently frozen.
      await this.repository.requireActiveWallet(client, customer);
      await withdrawalMovement(client, { ...withdrawal, exchange_user_id: customer.id }, withdrawal.amount, 'freeze', `customer:${customer.id}`, 'customer withdrawal');
      return { withdrawal };
    });
    if (result.failure) this.otp.failure(result.failure);
    return result;
  }
  async cancel(customer, id) {
    if (!isUUID(id)) throw httpError(400,'invalid_withdrawal','invalid withdrawal id');
    return this.repository.transaction(async client => {
      await this.repository.activeCustomer(client, customer);
      const withdrawal = await this.repository.find(client, customer.id, id);
      if (!withdrawal) throw httpError(404,'withdrawal_not_found','withdrawal not found');
      if (withdrawal.status === 'cancelled') return { withdrawal };
      if (withdrawal.status !== 'pending') throw httpError(409,'withdrawal_not_pending','only pending withdrawals can be cancelled');
      await withdrawalMovement(client, withdrawal, withdrawal.amount, 'unfreeze', `customer:${customer.id}`, 'customer cancelled withdrawal');
      return { withdrawal: await this.repository.cancel(client, id) };
    });
  }
}
