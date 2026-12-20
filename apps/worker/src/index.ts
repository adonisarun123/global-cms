import { Worker, type ConnectionOptions } from 'bullmq';
import { hostname } from 'node:os';
import { CmsClient } from './cms-client';
import { processJob, type JobData } from './processor';
import { runImport } from './run-import';
import { runWriteback } from './run-writeback';

export { processJob, CmsClient, runImport };

export const QUEUE_NAME = 'gcms-publications';

export interface StartOptions {
  redisUrl: string;
  cmsUrl: string;
  workerToken: string;
  concurrency?: number;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export function redisConnection(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password || undefined,
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

export function startWorker(opts: StartOptions) {
  const cms = new CmsClient(opts.cmsUrl, opts.workerToken);
  const workerId = `${hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
  const log = opts.log ?? ((msg, meta) => console.log(JSON.stringify({ level: 'info', msg, ...meta, workerId, at: new Date().toISOString() })));
  const worker = new Worker<JobData>(
    QUEUE_NAME,
    async (job) =>
      job.name === 'writeback'
        ? runWriteback((job.data as any).writebackId, { cms, env: opts.env ?? process.env, log })
        : job.name === 'import'
        ? runImport((job.data as any).dataSourceId, { cms, env: opts.env ?? process.env, log })
        : processJob(job.name === 'verify' ? 'verify' : 'deliver', job.data, { cms, workerId, env: opts.env, log }),
    { connection: redisConnection(opts.redisUrl), concurrency: opts.concurrency ?? 5 },
  );
  worker.on('failed', (job, err) => log('job failed', { jobId: job?.id, error: err.message }));
  // Redis connection errors: BullMQ reconnects by itself; log once per outage instead of flooding stderr.
  let redisDown = false;
  worker.on('error', (err) => {
    if (!redisDown) log('queue connection error; reconnecting', { error: err.message });
    redisDown = true;
  });
  worker.on('ready' as any, () => {
    if (redisDown) log('queue connection restored');
    redisDown = false;
  });
  return worker;
}
