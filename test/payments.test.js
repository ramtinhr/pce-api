import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exchangeDb } from './pglite.js';
import { Payments } from '../src/shared/services/payments.js';
import { WalletService } from '../src/shared/services/wallets.js';
import { PaymentProviders } from '../src/shared/infrastructure/payments/providers.js';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL } from './allowAll.js';

test('payment creation, retries, verified recovery, provider selection and webhook ownership', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const user = randomUUID(),
    other = randomUUID();
  for (const id of [user, other])
    await pg.query(
      'INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)',
      [id, id],
    );
  let timeout = true,
    verification = { unclear: true },
    requests = [];
  const gateway = {
    name: 'payment_intents',
    configured: true,
    async request(input) {
      requests.push(input);
      if (timeout) {
        timeout = false;
        throw new Error('upstream timed out after creating intent');
      }
      return { ref: input.authority, url: 'https://bank.test/pay' };
    },
    async verify() {
      return verification;
    },
  };
  const second = {
    ...gateway,
    name: 'second',
    async verify() {
      throw new Error('wrong provider');
    },
  };
  const providers = new PaymentProviders([gateway, second], gateway.name);
  const wallets = new WalletService(pg);
  const payments = new Payments({
    pg,
    wallets,
    providers,
    returnUrl: 'https://portal.test/wallet',
  });
  const key = randomUUID();
  await assert.rejects(
    payments.create(user, { amount: '10000' }, key),
    /timed out/,
  );
  const created = (await payments.create(user, { amount: '10000' }, key))
    .payment;
  assert.equal(requests[0].authority, requests[1].authority);
  assert.equal(
    new URL(requests[0].callbackUrl).searchParams.get('payment'),
    created.id,
  );
  assert.equal(
    (await payments.create(user, { amount: '10000' }, key)).payment.id,
    created.id,
  );
  assert.equal(requests.length, 2);
  await assert.rejects(payments.create(user, { amount: '20000' }, key), {
    statusCode: 409,
  });
  await assert.rejects(payments.create(user, { amount: '1e4' }, randomUUID()), {
    code: 'amount_out_of_range',
  });
  await assert.rejects(payments.confirm(other, created.id), {
    statusCode: 404,
  });
  assert.equal((await payments.list(other)).payments.length, 0);
  assert.equal(
    (await payments.confirm(user, created.id)).payment.status,
    'pending',
  );
  assert.equal((await wallets.list(user)).length, 0);
  verification = { paid: true };
  providers.defaultProvider = 'second'; // Existing payments retain their adapter.
  const credit = wallets.credit.bind(wallets);
  wallets.credit = async () => {
    throw new Error('credit unavailable');
  };
  await assert.rejects(
    payments.confirm(user, created.id),
    /credit unavailable/,
  );
  assert.equal(
    (await payments.get(user, created.id)).payment.status,
    'verified',
  );
  wallets.credit = credit;
  // Simulate a crash AFTER the wallet commit but BEFORE payment status is saved.
  const paid = payments.repository.paid.bind(payments.repository);
  payments.repository.paid = async () => {
    throw new Error('process crashed');
  };
  await assert.rejects(payments.confirm(user, created.id), /process crashed/);
  payments.repository.paid = paid;
  assert.equal(
    (await payments.confirm(user, created.id)).payment.status,
    'paid',
  );
  await payments.confirm(user, created.id);
  assert.equal((await wallets.get(user, 'IRT')).available, '10000');
  assert.equal((await wallets.entries(user)).entries.length, 1);
  const secret = 'a'.repeat(32);
  const customerAuth = {
    async authenticate(token) {
      return token === 'user'
        ? { id: user }
        : token === 'other'
          ? { id: other }
          : null;
    },
  };
  const app = await buildApp({
    pg,
    redis: {},
    auth: ALLOW_ALL,
    customerAuth,
    payments,
    paymentSettings: { webhookSecret: secret },
    logger: false,
  });
  t.after(() => app.close());
  assert.equal((await app.inject('/v1/payments')).statusCode, 401);
  assert.equal(
    (
      await app.inject({
        url: `/v1/payments/${created.id}`,
        headers: { authorization: 'Bearer other' },
      })
    ).statusCode,
    404,
  );
  const creationHeaders = {
    authorization: 'Bearer user',
    'idempotency-key': randomUUID(),
  };
  const httpCreated = await app.inject({
    method: 'POST',
    url: '/v1/payments',
    headers: creationHeaders,
    payload: { amount: '10000', provider: gateway.name },
  });
  assert.equal(httpCreated.statusCode, 200, httpCreated.body);
  const httpId = httpCreated.json().payment.id;
  assert.equal(httpCreated.json().payment.provider_ref, undefined);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: creationHeaders,
        payload: { amount: '10000', provider: gateway.name },
      })
    ).json().payment.id,
    httpId,
  );
  assert.equal((await payments.list(other)).payments.length, 0);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: { authorization: 'Bearer user' },
        payload: { amount: '10000' },
      })
    ).statusCode,
    400,
  );
  const signed = (payload) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return { 'content-type': 'application/json', 'x-hub-timestamp': timestamp,
      'x-hub-signature': createHmac('sha256', secret)
        .update(timestamp + '.' + JSON.stringify(payload)).digest('hex') };
  };
  const event = (id) => ({ id: randomUUID(), type: 'payment.succeeded', data: { id } });
  const delivered = event(created.id);
  const webhook = (headers) =>
    app.inject({
      method: 'POST',
      url: '/v1/payments/webhook/payment_intents',
      headers,
      payload: delivered,
    });
  assert.equal((await webhook({})).statusCode, 401);
  assert.equal(
    (await webhook({ 'x-payment-webhook-secret': 'wrong' })).statusCode,
    401,
  );
  assert.equal(
    (await webhook(signed(delivered))).statusCode,
    200,
  );
  assert.equal((await webhook(signed(delivered))).statusCode, 200);
  assert.equal((await webhook({ ...signed(delivered), 'x-hub-timestamp': '1000000000' })).statusCode, 401);
  const tampered = signed({ ...delivered, type: 'payment.failed' });
  assert.equal((await webhook(tampered)).statusCode, 401);
  assert.equal((await wallets.get(user, 'IRT')).available, '10000');

  providers.defaultProvider = gateway.name;
  verification = { paid: false, cancelled: true };
  const cancelled = (
    await payments.create(user, { amount: '10000' }, randomUUID())
  ).payment;
  assert.equal(
    (await payments.confirm(user, cancelled.id)).payment.status,
    'cancelled',
  );
  assert.equal((await wallets.get(user, 'IRT')).available, '10000');
  verification = { unclear: true };
  const pending = (
    await payments.create(user, { amount: '10000' }, randomUUID())
  ).payment;
  const pendingEvent = event(pending.id);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/payments/webhook/payment_intents',
    headers: signed(pendingEvent),
    payload: pendingEvent,
  });
  assert.equal(res.statusCode, 503); // Untrusted webhook status never credits.
  verification = { paid: true };
  await pg.query(
    "UPDATE public.marketbot_payments SET updated_at=now()-interval '2 minutes' WHERE id=$1",
    [pending.id],
  );
  await payments.reconcile();
  assert.equal((await payments.get(user, pending.id)).payment.status, 'paid');
  assert.equal((await wallets.get(user, 'IRT')).available, '20000');
  // Per-account admission limits don't block replays or other customers.
  let first;
  const firstKey = randomUUID();
  for (let n = 0; n < 20; n++) {
    const result = await payments.create(
      other,
      { amount: '10000' },
      n === 0 ? firstKey : randomUUID(),
    );
    first ??= result.payment;
  }
  await assert.rejects(
    payments.create(other, { amount: '10000' }, randomUUID()),
    { statusCode: 429 },
  );
  assert.equal(
    (await payments.create(other, { amount: '10000' }, firstKey)).payment.id,
    first.id,
  );
  assert.equal((await payments.list(other)).payments.length, 20);
});
