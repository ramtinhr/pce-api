import { CashSales } from '../../../shared/services/cashSales.js';
import { createHmac } from 'node:crypto';
import { Cash } from '../../../shared/services/cash.js';
import { WithdrawalOtp } from '../../services/withdrawal-otp.js';

export class SaleOtp extends WithdrawalOtp {
  static jobKind = 'sale_otp';
  intentHash(customer, sale) {
    return createHmac('sha256', this.sender.secret)
      .update(
        JSON.stringify([
          'cash-sale-USD',
          customer.id,
          customer.phone,
          sale.id,
          sale.site_id,
          sale.amount,
          sale.asset,
          sale.rate,
          sale.fee,
          sale.net,
          sale.expires_at,
        ]),
      )
      .digest('hex');
  }
}

export class PickupOtp extends WithdrawalOtp {
  static jobKind = 'pickup_otp';
  intentHash(customer, p) {
    return createHmac('sha256', this.sender.secret)
      .update(
        JSON.stringify([
          'cash-pickup-USD',
          customer.id,
          customer.phone,
          p.id,
          p.order_id,
          p.site_id,
          p.amount,
          p.buyer,
          p.receiver,
        ]),
      )
      .digest('hex');
  }
}

export default async function cashRoutes(app, { requireCustomer, auth }) {
  const cash = new Cash(app.pg);
  const otp = new PickupOtp(app.pg, auth);
  app.addHook('preHandler', requireCustomer);
  const sales = new CashSales(app.pg);
  const saleOtp = new SaleOtp(app.pg, auth);
  app.get('/cash/sales', (req) => sales.list(req.customer.id, Number(req.query.offset ?? 0)));
  app.post('/cash/sales', (req) =>
    sales.request(req.customer.id, req.body ?? {}, req.headers['idempotency-key']),
  );
  app.post('/cash/sales/:id/cancel', (req) => sales.cancel(req.customer.id, req.params.id));
  app.post('/cash/sales/:id/code', (req) => sales.send(req.params.id, req.customer.id, req.ip, saleOtp));
  app.post('/cash/sales/:id/confirm', (req) =>
    sales.confirm(req.params.id, req.customer.id, req.body ?? {}, saleOtp),
  );
  app.get('/cash/orders', (req) => cash.list(req.customer.id, Number(req.query.offset ?? 0)));
  app.post('/cash/orders', { bodyLimit: 4250000 }, (req) => cash.request(req.customer.id, req.body ?? {}));
  app.post('/cash/pickups/:id/code', (req) => cash.challenge(req.params.id, req.customer.id, req.ip, otp));
  app.post('/cash/pickups/:id/confirm', (req) =>
    cash.confirm(req.params.id, req.customer.id, req.body ?? {}, otp),
  );
}
