import { writeFileSync } from 'node:fs';
import { config } from './config.js';
import { createPool } from './shared/infrastructure/db.js';
import { loadPaymentSettings } from './shared/infrastructure/payments/providers.js';
import { loadCryptoSettings } from './shared/infrastructure/blockchain/verifier.js';
import { PayoutClient } from './shared/infrastructure/hd-wallet/payoutClient.js';
import { CryptoFunding } from './shared/services/cryptoFunding.js';
import { CryptoPayouts } from './shared/services/cryptoPayouts.js';
import { Payments } from './shared/services/payments.js';
import { WalletService } from './shared/services/wallets.js';
import { Withdrawals } from './backoffice/services/withdrawals.js';
import { senders } from './customers/infrastructure/senders.js';
import { Jobs } from './shared/jobs/store.js';
import { processor } from './shared/jobs/processor.js';
import { transport } from './shared/jobs/transport.js';

const pg = createPool(config.db);
pg.on('error', () => console.error('Worker database unavailable'));
const jobs = new Jobs(pg);
const withdrawals = new Withdrawals(pg, jobs);
const payments = new Payments({ pg, wallets: new WalletService(pg), ...loadPaymentSettings() });
const processJob = processor({
  jobs,
  payments,
  wallets: payments.wallets,
  secret: process.env.CUSTOMER_AUTH_SECRET,
  sms: senders(),
  settle: (job) =>
    withdrawals.review(
      job.reference,
      'paid',
      { revision: job.payload.revision, reason: job.payload.reason },
      job.payload.actor,
      'settle:' + job.id,
      job,
    ),
});
const settings = loadCryptoSettings();
const payouts = settings.payouts
  ? new CryptoPayouts({
      pg,
      funding: new CryptoFunding(pg, settings),
      signer: new PayoutClient(settings.payouts.socketPath),
    })
  : null;
const queues = transport({
  jobs,
  processJob,
  connection: config.redis,
  onHealthy: () => writeFileSync('/tmp/pce-worker-heartbeat', String(Date.now())),
});
let pending;
const timer = setInterval(() => {
  if (!payouts || pending) return;
  pending = payouts
    .runOnce()
    .catch(() => console.error('Payout processing failed'))
    .finally(() => {
      pending = null;
    });
}, 5000);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await Promise.all([pending, queues.close()]);
  await pg.end();
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
await queues.ready();
console.info('Job worker started');
