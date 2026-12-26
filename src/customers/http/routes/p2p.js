import { requireAccess } from '../../../shared/services/accountPolicy.js';
import { P2P } from '../../../shared/services/p2p.js';
export default async function p2pRoutes(app,{ requireCustomer }) {
  const p2p=new P2P(app.pg);
  const tradeGuard = {
    preHandler: [requireCustomer, async (req) => requireAccess(app.pg, req.customer.id, 'trade')],
  };
  const guard={preHandler:requireCustomer};
  app.get('/p2p/market',guard,req=>p2p.market(req.customer.id));
  app.get('/p2p/orders',guard,req=>p2p.orders(req.customer.id));
  app.post('/p2p/orders',tradeGuard,req=>p2p.place(req.customer.id,req.body,req.headers['idempotency-key']));
  app.post('/p2p/orders/:id/cancel',guard,req=>p2p.cancel(req.customer.id,req.params.id));
  app.get('/p2p/payments',guard,req=>p2p.list(req.customer.id));
  app.post('/p2p/reserve',tradeGuard,req=>p2p.reserve(req.customer.id,req.body));
  app.post('/p2p/payments/:id/receipt',{...guard,bodyLimit:768000},req=>p2p.receipt(req.customer.id,req.params.id,req.body));
  app.post('/p2p/payments/:id/confirm',guard,req=>p2p.confirm(req.customer.id,req.params.id));
  app.post('/p2p/payments/:id/dispute',guard,req=>p2p.confirm(req.customer.id,req.params.id,true));
}
