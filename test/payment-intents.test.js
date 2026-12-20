import { createHash, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PaymentIntentsGateway } from '../src/shared/infrastructure/payments/payment-intents.js';
import { loadPaymentSettings } from '../src/shared/infrastructure/payments/providers.js';

const config = { baseUrl: 'http://payments.test', apiKey: 'test-secret', apiSecret: 'signing-secret' };
const charge = {
  authority: 'MB-00112233445566AA',
  amountToman: 10000,
  callbackUrl: 'https://app.test/callback',
};
const intent = {
  id: 'intent-1',
  paymentUrl: 'https://bank.test/pay',
  amount: '100000',
  currency: 'IRR',
  method: 'kaino_deposit',
  status: 'requires_action',
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status });

test('provider settings reject invalid configuration and default to disabled', () => {
  assert.deepEqual(loadPaymentSettings({}).providers.available(), []);
  assert.throws(
    () => loadPaymentSettings({ PAYMENT_PROVIDER: '__proto__' }),
    /Unsupported/,
  );
  assert.throws(
    () => new PaymentIntentsGateway({ ...config, baseUrl: 'file:///tmp/key' }),
    /HTTP/,
  );
});

test('development defaults to the local frontend; production requires an explicit HTTPS return URL', () => {
  const env = {
    PAYMENT_PROVIDER: 'payment_intents',
    PAYMENT_API_URL: config.baseUrl,
    PAYMENT_API_KEY: config.apiKey,
    PAYMENT_API_SECRET: config.apiSecret,
    PAYMENT_RETURN_URL: '',
  };
  assert.equal(
    loadPaymentSettings(env).returnUrl,
    'http://localhost:3001/wallet',
  );
  assert.equal(
    loadPaymentSettings({
      ...env,
      PAYMENT_RETURN_URL: ' https://portal.test/wallet ',
    }).returnUrl,
    'https://portal.test/wallet',
  );
  for (const value of ['', 'relative/path', 'http://portal.test/wallet']) {
    assert.throws(
      () =>
        loadPaymentSettings({
          ...env,
          NODE_ENV: 'production',
          PAYMENT_RETURN_URL: value,
        }),
      /PAYMENT_RETURN_URL/,
    );
  }
  assert.throws(
    () => loadPaymentSettings({ ...env, PAYMENT_RETURN_URL: 'bad url' }),
    /PAYMENT_RETURN_URL/,
  );
  assert.throws(
    () => loadPaymentSettings({ ...env, PAYMENT_API_URL: '' }),
    /PAYMENT_API_URL/,
  );
  assert.equal(
    loadPaymentSettings({
      ...env,
      NODE_ENV: 'production',
      PAYMENT_API_URL: 'https://payments.test',
      PAYMENT_RETURN_URL: 'https://portal.test/wallet',
    }).providers.get().name,
    'payment_intents',
  );
});

test('checkout sends Rial, stable idempotency key, return URLs and server API key; omits unrelated fields', async () => {
  const gateway = new PaymentIntentsGateway({
    ...config,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://payments.test/api/v1/payment-intents');
      assert.equal(options.headers['x-api-key'], config.apiKey);
      assert.equal(options.redirect, 'error');
      const headers = options.headers;
      assert.match(headers['x-hub-timestamp'], /^\d{10}$/);
      assert.match(headers['x-hub-nonce'], /^[a-f0-9]{48}$/);
      const canonical = [options.method, new URL(url).pathname,
        headers['x-hub-timestamp'], headers['x-hub-nonce'],
        createHash('sha256').update(options.body ?? '').digest('hex')].join('\n');
      assert.equal(headers['x-hub-signature'], createHmac('sha256', config.apiSecret)
        .update(canonical).digest('hex'));
      assert.deepEqual(JSON.parse(options.body), {
        method: 'kaino_deposit',
        amount: '100000',
        idempotencyKey: charge.authority,
        successUrl: charge.callbackUrl,
        cancelUrl: charge.callbackUrl,
      });
      return json(intent, 201);
    },
  });
  assert.deepEqual(await gateway.request(charge), {
    ref: 'intent-1',
    url: 'https://bank.test/pay',
  });
});

test('missing credentials, upstream errors and malformed checkout responses fail without disclosing secrets', async () => {
  const missing = new PaymentIntentsGateway({ ...config, apiKey: '' });
  await assert.rejects(missing.request(charge), {
    code: 'gateway_unavailable',
  });
  for (const result of [
    () => json({ message: config.apiKey }, 401),
    () => json({}),
    () => json({ ...intent, paymentUrl: 'javascript:alert(1)' }),
    () => {
      throw new Error(config.apiKey);
    },
  ]) {
    const gateway = new PaymentIntentsGateway({
      ...config,
      fetchImpl: async () => result(),
    });
    await assert.rejects(
      gateway.request(charge),
      (err) =>
        err.code === 'gateway_unavailable' &&
        !err.message.includes(config.apiKey),
    );
  }
});

test('HTTP 200 and browser success parameters never prove an unpaid intent was paid', async () => {
  const gateway = new PaymentIntentsGateway({
    ...config,
    fetchImpl: async () => json(intent),
  });
  const result = await gateway.verify({
    ref: intent.id,
    amountToman: 10000,
    params: { Status: 'OK', status: '200' },
  });
  assert.equal(result.unclear, true);
  assert.notEqual(result.paid, true);
});

test('gateway failures retain only safe, structured upstream diagnostics', async () => {
  const cases = [
    [() => json({ message: config.apiKey }, 401),
      { reason: 'http_error', upstreamStatus: 401 }],
    [() => new Response(config.apiKey),
      { reason: 'invalid_response', upstreamStatus: 200 }],
    [() => json([]),
      { reason: 'invalid_response', upstreamStatus: 200 }],
    [() => { throw new DOMException(config.apiKey, 'TimeoutError'); },
      { reason: 'timeout' }],
    [() => { throw new TypeError(config.apiKey, {
      cause: Object.assign(new Error(config.apiKey), { code: 'ECONNREFUSED' }),
    }); }, { reason: 'network_error', transportCode: 'ECONNREFUSED' }],
    [() => { throw Object.assign(new Error(config.apiKey), { code: config.apiKey }); },
      { reason: 'network_error' }],
  ];
  for (const [respond, expected] of cases) {
    const gateway = new PaymentIntentsGateway({
      ...config, fetchImpl: async () => respond(),
    });
    await assert.rejects(gateway.request(charge), (err) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.code, 'gateway_unavailable');
      assert.deepEqual(err.paymentGateway, { operation: 'create', ...expected });
      assert.equal(JSON.stringify(err).includes(config.apiKey), false);
      assert.equal(err.cause, undefined);
      return true;
    });
  }
});

test('mismatched identity, method, currency or amount stays pending; no unrelated upstream data retained', async () => {
  for (const changed of [
    { id: 'other' },
    { method: 'kaino_payout' },
    { currency: 'IRT' },
    { amount: '10000' },
    { amount: '100000.1' },
    { amount: null },
  ]) {
    const gateway = new PaymentIntentsGateway({
      ...config,
      fetchImpl: async () => json({ ...intent, ...changed, secret: 'private' }),
    });
    const outcome = await gateway.verify({
      ref: intent.id,
      amountToman: 10000,
    });
    assert.equal(outcome.unclear, true);
    assert.equal(outcome.raw.secret, undefined);
  }
});

test('service-declared failures and cancellations are terminal without a wallet credit', async () => {
  for (const status of ['failed', 'cancelled']) {
    const gateway = new PaymentIntentsGateway({
      ...config,
      fetchImpl: async () => json({ ...intent, status }),
    });
    const outcome = await gateway.verify({
      ref: intent.id,
      amountToman: 10000,
    });
    assert.equal(outcome.paid, false);
    assert.equal(outcome.cancelled, status === 'cancelled');
  }
});

test('verification confirms remotely then accepts a matching paid intent', async () => {
  const calls = [];
  const gateway = new PaymentIntentsGateway({
    ...config,
    fetchImpl: async (url, options) => {
      calls.push([url, options.method]);
      return json(
        options.method === 'POST' ? {} : { ...intent, status: 'succeeded' },
      );
    },
  });
  const outcome = await gateway.verify({ ref: intent.id, amountToman: 10000 });
  assert.equal(outcome.paid, true);
  assert.equal(outcome.refId, intent.id);
  assert.deepEqual(calls, [
    ['http://payments.test/api/v1/payment-intents/intent-1/confirm', 'POST'],
    ['http://payments.test/api/v1/payment-intents/intent-1', 'GET'],
  ]);
});

test('HTTP success from confirm does not credit an unknown or pending payment status', async () => {
  for (const status of [
    'paid',
    'created',
    'requires_action',
    'pending',
    'processing',
    200,
    'unknown',
  ]) {
    const gateway = new PaymentIntentsGateway({
      ...config,
      fetchImpl: async () => json({ ...intent, status }),
    });
    assert.equal(
      (await gateway.verify({ ref: intent.id, amountToman: 10000 })).unclear,
      true,
    );
  }
});

test('gateway trace correlates each attempt and excludes credentials and raw upstream data', async () => {
  const entries = [];
  const log = { info: (entry) => entries.push(entry), warn: (entry) => entries.push(entry) };
  let fail = false;
  const gateway = new PaymentIntentsGateway({ ...config, fetchImpl: async () =>
    fail ? json({ secret: 'upstream-private' }, 403) : json({ ...intent, secret: 'upstream-private' }) });
  await gateway.request({ ...charge, log });
  fail = true;
  await assert.rejects(gateway.request({ ...charge, log }));
  assert.deepEqual(entries.map((e) => e.phase), ['started', 'completed', 'started', 'failed']);
  assert.equal(entries[0].callId, entries[1].callId);
  assert.notEqual(entries[0].callId, entries[2].callId);
  assert.equal(entries[0].paymentId, charge.authority);
  assert.equal(entries[0].amountRial, '100000');
  assert.equal(entries[3].upstreamStatus, 403);
  assert.equal(entries[3].reason, 'http_error');
  assert.ok(entries[1].durationMs >= 0);
  const serialized = JSON.stringify(entries);
  for (const privateValue of [config.apiKey, config.apiSecret, 'upstream-private', intent.paymentUrl, charge.callbackUrl])
    assert.equal(serialized.includes(privateValue), false);
});
