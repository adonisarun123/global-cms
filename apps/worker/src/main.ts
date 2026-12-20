import { startWorker } from './index';

const required = (name: string) => {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return v;
};

const worker = startWorker({
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  cmsUrl: process.env.CMS_URL ?? 'http://127.0.0.1:1337',
  workerToken: required('WORKER_TOKEN'),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
});

const shutdown = async () => {
  await worker.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
console.log('gcms worker started');
