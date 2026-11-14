import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSms, SmsIrSms, KavenegarSms, ConsoleSms } from '../src/customers/infrastructure/sms.js';

const settings = { provider: 'smsir', smsirApiKey: 'test-key', smsirTemplateId: '12345' };
const failure = (error) => error.statusCode === 502 && error.code === 'sms_failed';

test('SMS factory selects strategies and forbids production console delivery', () => {
  assert.ok(createSms(settings, {}) instanceof SmsIrSms);
  assert.ok(createSms({ provider: 'kavenegar' }, {}) instanceof KavenegarSms);
  assert.ok(createSms({ provider: 'console' }, {}) instanceof ConsoleSms);
  assert.throws(() => createSms({ provider: 'console' }, { production: true }), /not allowed/);
  assert.throws(() => createSms({ provider: 'invalid' }, {}), /unknown SMS_PROVIDER/);
});

test('sms.ir sends an authenticated verification request and preserves leading zeros', async () => {
  let calls = 0;
  const sms = createSms(settings, { fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.sms.ir/v1/send/verify');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['X-API-KEY'], 'test-key');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), {
      mobile: '09121234567', templateId: 12345,
      parameters: [{ name: 'Code', value: '001234' }],
    });
    return new Response(JSON.stringify({ status: 1, data: { messageId: 123, cost: 1 } }));
  } });
  assert.equal(sms.configured, true);
  await sms.sendCode('+989121234567', '001234');
  assert.equal(calls, 1);
});

test('sms.ir supports a custom template parameter and local phone numbers', async () => {
  const sms = createSms({ ...settings, smsirParameterName: 'OTP' }, {
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.mobile, '09121234567');
      assert.deepEqual(body.parameters, [{ name: 'OTP', value: '123456' }]);
      return new Response('{"status":1}');
    },
  });
  await sms.sendCode('09121234567', '123456');
});

test('sms.ir rejects missing and invalid settings without calling the API', async () => {
  for (const override of [
    { smsirApiKey: '' }, { smsirTemplateId: undefined }, { smsirTemplateId: '' },
    { smsirTemplateId: 'abc' }, { smsirTemplateId: '0' }, { smsirTemplateId: '-1' },
    { smsirTemplateId: '1.5' }, { smsirTemplateId: '9007199254740992' },
    { smsirParameterName: '' }, { smsirParameterName: ' ' },
  ]) {
    const sms = createSms({ ...settings, ...override }, {
      fetchImpl: async () => assert.fail('unconfigured provider must not send'),
    });
    assert.equal(sms.configured, false);
    await assert.rejects(sms.sendCode('+989121234567', '123456'),
      (error) => error.statusCode === 503 && error.code === 'sms_unavailable');
  }
});

test('sms.ir normalizes HTTP, provider, malformed response and transport failures without retrying', async () => {
  for (const response of [
    () => new Response('{"status":1}', { status: 500 }),
    () => new Response('{"status":10,"message":"invalid key"}'),
    () => new Response('not json'),
    () => new Response('null'),
    () => new Response('{}'),
    () => { throw new Error('network error'); },
    () => { throw new DOMException('timed out', 'TimeoutError'); },
  ]) {
    let calls = 0;
    const sms = createSms(settings, { fetchImpl: async () => { calls++; return response(); } });
    await assert.rejects(sms.sendCode('+989121234567', '123456'), failure);
    assert.equal(calls, 1);
  }
});

test('Kavenegar keeps its existing request format through the factory', async () => {
  const sms = createSms({ provider: 'kavenegar', kavenegarApiKey: 'key', kavenegarTemplate: 'OTP' }, {
    fetchImpl: async (url, options) => {
      assert.equal(url.origin, 'https://api.kavenegar.com');
      assert.equal(url.searchParams.get('receptor'), '09121234567');
      assert.equal(url.searchParams.get('token'), '001234');
      assert.equal(url.searchParams.get('template'), 'OTP');
      assert.equal(options.method, 'POST');
      return new Response('{"return":{"status":200}}');
    },
  });
  await sms.sendCode('+989121234567', '001234');
});
