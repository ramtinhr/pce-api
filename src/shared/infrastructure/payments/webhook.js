import { createHmac, timingSafeEqual } from 'node:crypto';

export async function paymentWebhook(app, { secret = '' }) {
  // This encapsulated parser preserves the exact signed bytes for this route.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' },
    (_req, body, done) => done(null, body));
  app.post('/payments/webhook/payment_intents', { bodyLimit: 256 * 1024 },
    async (req, reply) => {
      const timestamp = req.headers['x-hub-timestamp'] ?? '';
      const signature = req.headers['x-hub-signature'] ?? '';
      if (!secret || !/^\d{10}$/.test(timestamp) ||
          Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
          typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) ||
          !Buffer.isBuffer(req.body))
        return reply.code(401).send({ error: 'unauthorized' });
      const expected = createHmac('sha256', secret)
        .update(timestamp + '.').update(req.body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex')))
        return reply.code(401).send({ error: 'unauthorized' });
      let event;
      try { event = JSON.parse(req.body.toString('utf8')); }
      catch { return reply.code(400).send({ error: 'invalid event' }); }
      if (!event || typeof event.id !== 'string' ||
          typeof event.type !== 'string' || typeof event.data?.id !== 'string')
        return reply.code(400).send({ error: 'invalid event' });
      // Events only trigger authoritative reconciliation of a saved payment.
      // Wallet receipts make repeated deliveries idempotent; event claims never credit.
      req.log.info({ event: 'payment.webhook', phase: 'authenticated',
        eventId: event.id, intentId: event.data.id,
        eventType: ['payment.succeeded', 'payment.failed', 'payment.pending',
          'payment.cancelled'].includes(event.type) ? event.type : 'unknown',
      }, 'payment webhook received');
      try {
        const result = await app.payments.notify('payment_intents', event.data.id);
        req.log.info({ event: 'payment.webhook', phase: 'completed', eventId: event.id },
          'payment webhook reconciled');
        return result;
      } catch (err) {
        req.log.warn({ event: 'payment.webhook', phase: 'deferred', eventId: event.id,
          status: err.statusCode, paymentGateway: err.paymentGateway },
        'payment webhook reconciliation deferred');
        throw err;
      }
    });
}
