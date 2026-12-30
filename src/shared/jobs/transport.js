import { Queue, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { lane } from './store.js';

// The scheduler can republish any unclaimed ID after Redis loss. Each consumer
// takes a fenced Postgres lease before seeing any business data.
export function transport({
  jobs,
  processJob,
  connection,
  prefix = 'pce-jobs-v1',
  log = console,
  onHealthy = () => {},
}) {
  const queues = {},
    workers = [];
  const workerId = randomUUID();
  let stopped = false,
    scheduled = 0,
    flight;
  const report = () => log.error('queue transport unavailable');
  for (const [name, concurrency] of Object.entries({ sms: 8, finance: 3, maintenance: 1 })) {
    const queue = new Queue(name, {
      prefix,
      connection: { ...connection, maxRetriesPerRequest: 1, enableOfflineQueue: false },
    });
    const worker = new Worker(name, (job) => processJob(job.data.id, name), {
      prefix,
      connection,
      concurrency,
    });
    queue.on('error', report);
    worker.on('error', report);
    worker.on('failed', () => log.error('delivery deferred to database recovery'));
    queues[name] = queue;
    workers.push(worker);
  }
  async function tick() {
    if (scheduled < Date.now()) {
      await jobs.schedule();
      scheduled = Date.now() + 30000;
    }
    const due = await jobs.due();
    for (const [name, queue] of Object.entries(queues)) {
      const batch = due
        .filter((job) => lane(job.kind) === name)
        .map((job) => ({
          name: 'run',
          data: { id: job.id },
          opts: {
            jobId: job.id + '-' + job.attempts,
            priority: job.kind === 'login' || job.kind === 'signup' ? 5 : 1,
            removeOnComplete: true,
            removeOnFail: true,
          },
        }));
      if (batch.length) await queue.addBulk(batch);
    }
    await queues.finance.getJobCounts('active');
    await jobs.pg.query(
      `INSERT INTO public.api_job_workers(id) VALUES($1)
   ON CONFLICT(id) DO UPDATE SET seen_at=now()`,
      [workerId],
    );
    onHealthy();
  }
  const poll = () => {
    if (!flight && !stopped)
      flight = tick()
        .catch(report)
        .finally(() => {
          flight = null;
        });
  };
  const timer = setInterval(poll, 750);
  return {
    async ready() {
      await Promise.all([...workers, ...Object.values(queues)].map((w) => w.waitUntilReady()));
      poll();
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await flight;
      await Promise.all(workers.map((w) => w.close()));
      await Promise.all(Object.values(queues).map((q) => q.close()));
      await jobs.pg.query('DELETE FROM public.api_job_workers WHERE id=$1', [workerId]);
    },
  };
}
