import { createHash, timingSafeEqual } from 'node:crypto';
const digest = (value) => createHash('sha256').update(value).digest();
export async function paymentWebhook(app, { secret = '' }) {
  app.post(
    '/payments/webhook/payment_intents',
    { bodyLimit: 4096 },
    async (req, reply) => {
      const supplied = req.headers['x-payment-webhook-secret'];
      if (
        !secret ||
        typeof supplied !== 'string' ||
        !timingSafeEqual(digest(secret), digest(supplied))
      )
        return reply.code(401).send({ error: 'unauthorized' });
      return app.payments.notify('payment_intents', req.body?.paymentIntentId);
    },
  );
}
