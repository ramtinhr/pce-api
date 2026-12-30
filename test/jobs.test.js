import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { exchangeDb } from './pglite.js';
import { Jobs } from '../src/shared/jobs/store.js';
import { processor } from '../src/shared/jobs/processor.js';
import { transport } from '../src/shared/jobs/transport.js';
import { overview, trace } from '../src/backoffice/services/jobs.js';
import { CustomerAuth } from '../src/customers/services/auth.js';
import { PaymentProviders } from '../src/shared/infrastructure/payments/providers.js';
import { Payments } from '../src/shared/services/payments.js';
import { WalletService } from '../src/shared/services/wallets.js';

const secret = 'test'.repeat(10);
test('transactional outbox, fenced retries, SMS privacy, job traces and wallet recovery', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const jobs = new Jobs(pg);
  const sent = [];
  const client = { configured: true, sendCode: async (phone, code) => sent.push({ phone, code }) };
  const auth = new CustomerAuth(pg, { jobs, secret, sms: client, resendSeconds: 0 });
  const phone = '+989121234567';
  const first = await auth.send(phone, '127.0.0.1');
  const second = await auth.send(phone, '127.0.0.1');
  assert.equal(sent.length, 0);
  const list = () => pg.query('SELECT * FROM api_jobs ORDER BY created_at').then((r) => r.rows);
  const [a, b] = await list();
  assert.equal(first.challenge_id, a.reference);
  assert.equal(second.challenge_id, b.reference);
  const sms = {
    login: [
      {
        name: 'primary',
        client: {
          sendCode() {
            throw Error(phone);
          },
        },
      },
      { name: 'backup', client },
    ],
  };
  const run = processor({ jobs, secret, sms });
  await run(a.id, 'sms');
  await run(b.id, 'sms');
  assert.deepEqual(
    (await list()).map((j) => j.state),
    ['cancelled', 'retrying'],
  );
  await pg.query('UPDATE api_jobs SET run_at=now()');
  await run(b.id, 'sms');
  await run(b.id, 'sms');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phone, phone);
  assert.match(sent[0].code, /^[0-9]{6}$/);
  assert.equal((await list())[1].payload, null);
  assert.equal(
    (await pg.query('SELECT code_hash FROM marketbot_customer_challenges WHERE id=$1', [b.reference])).rows[0]
      .code_hash,
    auth.signature(b.reference, sent[0].code),
  );
  const view = await overview(pg, {});
  assert.equal(view.jobs.length, 2);
  assert.equal(view.providers.find((p) => p.provider === 'primary').failures, 1);
  assert.equal(view.providers.find((p) => p.provider === 'backup').accepted, 1);
  assert(!JSON.stringify(view).includes(phone));
  assert(!JSON.stringify(view).includes('payload'));
  const history = await trace(pg, b.id);
  assert.equal(history.events[0].provider, 'backup');
  assert.deepEqual(
    history.events.map((e) => e.state),
    ['completed', 'active', 'retrying', 'active', 'waiting'],
  );
  await assert.rejects(jobs.retry(b.id, 'root'));
  await auth.send(phone, '127.0.0.1');
  await pg.query("UPDATE api_jobs SET expires_at=now() WHERE state='waiting'");
  await jobs.due();
  assert.equal((await list())[2].state, 'expired');
  const cleanup = await jobs.enqueue(pg, 'cleanup', randomUUID());
  const auditId = await jobs.enqueue(pg, 'ledger_audit', randomUUID());
  await run(auditId, 'maintenance');
  assert.equal((await trace(pg, auditId)).events[0].state, 'completed');
  const initial = await jobs.claim(cleanup, 'maintenance');
  assert.equal(await jobs.claim(cleanup, 'maintenance'), undefined);
  await pg.query("UPDATE api_jobs SET lease_until=now() WHERE state='active'");
  await jobs.due();
  assert.equal(await jobs.finish(initial, 'completed'), false);
  const next = await jobs.claim(cleanup, 'maintenance');
  await jobs.finish(next, 'failed');
  await jobs.retry(cleanup, 'reviewer');
  await run(cleanup, 'maintenance');
  assert.equal((await trace(pg, cleanup)).events[0].state, 'completed');
  const user = randomUUID();
  await pg.query('INSERT INTO exchange.users(kyc_level,id,username,display_name) VALUES(2,$1,$2,$2)', [
    user,
    user,
  ]);
  const providers = new PaymentProviders(
    [
      {
        name: 'payment_intents',
        configured: true,
        request: async ({ authority }) => ({ ref: authority, url: 'https://test.invalid' }),
        verify: async () => ({ paid: true }),
      },
    ],
    'payment_intents',
  );
  const wallets = new WalletService(pg);
  const settings = { pg, providers, wallets, returnUrl: 'https://example.test' };
  const api = new Payments({ ...settings, jobs });
  const payments = new Payments(settings);
  const { payment } = await api.create(user, { amount: '10000' }, randomUUID());
  await api.confirm(user, payment.id);
  await api.notify('payment_intents', payment.id);
  assert.equal((await wallets.list(user)).length, 0);
  const key = randomUUID();
  const submit = (amount) =>
    wallets.queueCredit(jobs, user, 'IRT', { amount, reason: 'approved' }, 'admin:manager', key);
  const credit = await submit('300');
  assert.equal((await submit('300')).job_id, credit.job_id);
  await assert.rejects(submit('301'));
  const apply = processor({ jobs, wallets });
  await apply(credit.job_id, 'finance');
  await apply(credit.job_id, 'finance');
  assert.equal((await trace(pg, credit.job_id)).events[0].state, 'completed');
  assert.equal(Number((await wallets.list(user))[0].available), 300);
  const charge = (await list()).find((j) => j.kind === 'payment');
  const processCharge = processor({ jobs, payments });
  const paid = payments.repository.paid.bind(payments.repository);
  payments.repository.paid = async () => {
    throw Error('lost acknowledgement');
  };
  await processCharge(charge.id, 'finance');
  payments.repository.paid = paid;
  await pg.query("UPDATE api_jobs SET run_at=now() WHERE state='retrying'");
  await processCharge(charge.id, 'finance');
  assert.equal((await api.get(user, payment.id)).payment.status, 'paid');
  assert.equal(
    (await pg.query("SELECT count(*) AS n FROM exchange.wallet_entries WHERE reference_type='payment'"))
      .rows[0].n,
    1,
  );
});
test(
  'BullMQ dispatches outbox IDs through real Redis',
  { skip: !process.env.TEST_REDIS_PORT, timeout: 30000 },
  async (t) => {
    const pg = await exchangeDb();
    t.after(() => pg.end());
    const jobs = new Jobs(pg);
    const sent = [];
    const client = { configured: true, sendCode: async (phone, code) => sent.push(code) };
    await new CustomerAuth(pg, { jobs, secret, sms: client }).send('+989123456789', '127.0.0.1');
    const queues = transport({
      jobs,
      processJob: processor({ jobs, secret, sms: { login: [{ name: 'mock', client }] } }),
      prefix: 'test-' + randomUUID(),
      connection: { host: '127.0.0.1', port: Number(process.env.TEST_REDIS_PORT) },
    });
    try {
      await queues.ready();
      for (let i = 0; i < 60 && !sent.length; i++) await wait(150);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^\d{6}$/);
    } finally {
      await queues.close();
    }
  },
);
