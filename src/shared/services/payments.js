import { PaymentProviders } from '../infrastructure/payments/providers.js';
import {
  PaymentRepository,
  paymentView,
} from '../infrastructure/payments/repository.js';
import { requestKey } from './financialRequests.js';
import { httpError } from '../domain/errors.js';
import { isUUID } from '../infrastructure/exchange.js';

const MIN = 10000n,
  MAX = 100000000n;
export class Payments {
  constructor({
    pg, jobs,
    wallets,
    providers = new PaymentProviders(),
    returnUrl = '',
    log,
  }) {
    this.repository = new PaymentRepository(pg);
    Object.assign(this, { jobs, wallets, providers, returnUrl, log });
  }
  config() {
    return {
      min_toman: Number(MIN),
      max_toman: Number(MAX),
      providers: this.providers.available(),
      default_provider: this.providers.defaultProvider,
    };
  }
  list(userId) {
    return this.repository.list(userId).then((payments) => ({ payments }));
  }
  async create(userId, body, key) {
    requestKey(key);
    const amount = body?.amount;
    if (
      typeof amount !== 'string' ||
      !/^[1-9]\d{0,14}$/.test(amount) ||
      BigInt(amount) < MIN ||
      BigInt(amount) > MAX
    )
      throw httpError(400, 'amount outside payment limits', {
        code: 'amount_out_of_range',
      });
    if (Object.keys(body).some((k) => !['amount', 'provider'].includes(k)))
      throw httpError(400, 'unknown payment field');
    const provider = this.providers.get(body.provider);
    const row = await this.repository.claim(
      userId,
      amount,
      provider.name,
      key,
      this.returnUrl,
    );
    return { payment: paymentView(await this.checkout(row)) };
  }
  async checkout(row) {
    // Persist identity before contacting the gateway. Timeouts and restarts reuse
    // the same provider idempotency key.
    if (row.status !== 'creating') return row;
    const checkout = await this.providers.get(row.provider).request({
      authority: row.id,
      amountToman: row.amount,
      callbackUrl: row.return_url,
      log: this.log,
    });
    await this.repository.checkout(row.id, checkout.ref, checkout.url);
    this.log?.info({ event: 'payment.checkout', paymentId: row.id, status: 'pending' }, 'payment checkout saved');
    return this.repository.get(row.id, row.user_id);
  }
  async get(userId, id) {
    this.validateId(id);
    return { payment: paymentView(await this.repository.get(id, userId)) };
  }
  validateId(id) {
    if (!isUUID(id)) throw httpError(400, 'invalid payment id');
  }
  async confirm(userId, id) {
    this.validateId(id);
    if (this.jobs) {
      const row = await this.repository.get(id, userId);
      if (['creating', 'pending', 'verified'].includes(row.status)) await this.jobs.payment(id);
      return { payment: paymentView(row) };
    }
    let row = await this.checkout(await this.repository.get(id, userId));
    if (row.status === 'pending') {
      const result = await this.providers
        .get(row.provider)
        .verify({ ref: row.provider_ref, amountToman: row.amount, paymentId: id, log: this.log });
      this.log?.info({ event: 'payment.verification', paymentId: id,
        outcome: result.paid === true ? 'succeeded' : result.paid === false ? (result.cancelled ? 'cancelled' : 'failed') : 'unresolved',
      }, 'payment verification result');
      if (result.paid === true) await this.repository.verified(id, 'verified');
      else if (result.paid === false && !result.unclear)
        await this.repository.verified(
          id,
          result.cancelled ? 'cancelled' : 'failed',
        );
      row = await this.repository.get(id, userId);
    }
    // Durable verified state survives a credit failure. WalletService commits its
    // own financial receipt and ledger atomically; retries use this permanent key.
    if (row.status === 'verified') {
      this.log?.info({ event: 'payment.credit', paymentId: id, phase: 'started' }, 'payment wallet credit');
      await this.wallets.credit(
        row.user_id,
        'IRT',
        {
          amount: (BigInt(row.amount) - BigInt(row.platform_fee ?? 0)).toString(),
          reason: 'Bank gateway deposit',
          reference_type: 'payment',
          reference_id: row.id,
        },
        'payment-service',
        `payment:${row.id}`,
      );
      await this.repository.paid(id);
      this.log?.info({ event: 'payment.credit', paymentId: id, phase: 'completed' }, 'payment wallet credited');
    }
    return { payment: paymentView(await this.repository.get(id, userId)) };
  }
  async reconcile(log) {
    const rows = await this.repository.due();
    for (const row of rows) {
      await this.repository.attempted(row.id);
      try {
        await this.confirm(null, row.id);
      } catch (err) {
        log?.warn(
          { paymentId: row.id, status: err.statusCode, paymentGateway: err.paymentGateway },
          'payment reconciliation deferred',
        );
      }
    }
  }
  async notify(provider, ref) {
    if (typeof ref !== 'string' || !ref || ref.length > 256)
      throw httpError(400, 'invalid payment reference');
    const row = await this.repository.byReference(provider, ref);
    if (!row) throw httpError(404, 'payment not found');
    if (this.jobs) {
      if (['creating', 'pending', 'verified'].includes(row.status)) await this.jobs.payment(row.id, true);
      return { ok: true };
    }
    const result = await this.confirm(null, row.id);
    if (['creating', 'pending', 'verified'].includes(result.payment.status))
      throw httpError(503, 'payment verification pending');
    return { ok: true };
  }
}
