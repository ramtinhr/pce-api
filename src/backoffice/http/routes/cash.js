import { WarehouseReceipts } from '../../services/receipts.js';
import { CashSales } from '../../../shared/services/cashSales.js';
import { Cash } from '../../../shared/services/cash.js';

export default async function cashRoutes(app, { guestOtp }) {
  const cash = new Cash(app.pg);
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!req.admin?.username || (req.method !== 'GET' && req.headers['x-marketbot-intent'] !== 'cash'))
      return reply.code(403).send({ error: 'cash operator and intent required' });
  });
  const sales = new CashSales(app.pg, app.wallets);
  app.get('/cash/sales', (req) => sales.queue(Number(req.query.offset ?? 0)));
  app.post('/cash/sales/:id/review', (req) =>
    sales.review(req.params.id, req.body ?? {}, req.admin.username),
  );
  const receipts = new WarehouseReceipts(app.pg, sales);
  const read = { config: { roles: ['warehouse_admin', 'warehouse_keeper'] } };
  app.get('/cash/receipts', read, (req) => receipts.list(req.admin, req.query));
  app.get('/cash/receipts/:id/document', read, async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Cross-Origin-Resource-Policy', 'same-origin');
    return reply.type('image/jpeg').send(await receipts.document(req.admin, req.params.id));
  });
  app.post('/cash/receipts', { config: { roles: ['warehouse_keeper'] }, bodyLimit: 4250000 }, (req) =>
    receipts.submit(req.admin, req.body ?? {}),
  );
  app.post('/cash/receipts/:id/decision', { config: { roles: ['warehouse_admin'] } }, (req) =>
    receipts.decide(req.admin, req.params.id, req.body ?? {}),
  );
  app.get('/cash/orders', (req) => cash.queue(Number(req.query.offset ?? 0)));
  app.get('/cash/sites', async () => ({
    sites: (await app.pg.query('SELECT id,address FROM public.cash_sites ORDER BY address')).rows,
  }));
  app.post('/cash/sites', (req) => cash.site(req.body ?? {}));
  app.post('/cash/transfers', (req) => cash.transfer(req.body ?? {}, req.admin.username));
  app.get('/cash/orders/:id/card', async (req, reply) => {
    const image = await cash.guestCard(req.params.id);
    req.log.info({ operator: req.admin.username, orderId: req.params.id }, 'guest identity card viewed');
    return reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .type('image/jpeg')
      .send(image);
  });
  app.post('/cash/pickups/:id/guest-code', (req) =>
    cash.guestCode(req.params.id, req.admin.username, req.ip, guestOtp),
  );
  app.post('/cash/orders/:id/decision', (req) =>
    cash.decide(req.params.id, req.body ?? {}, req.admin.username),
  );
  app.post('/cash/pickups/:id/release', (req) =>
    cash.release(req.params.id, req.body ?? {}, req.admin.username, guestOtp),
  );
}
