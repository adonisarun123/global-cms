import { startWorker } from './index';
import { WorkerMetrics, startHttp } from './observability';

const required = (name: string) => {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required environment variable ${name}`);
    process.exit(1);
  }
  return v;
};

const metrics = new WorkerMetrics();
const http = startHttp(metrics, Number(process.env.WORKER_HTTP_PORT ?? 9464), process.env.WORKER_METRICS_TOKEN || undefined);

const worker = startWorker({
  metrics,
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  cmsUrl: process.env.CMS_URL ?? 'http://127.0.0.1:1337',
  workerToken: required('WORKER_TOKEN'),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
});

const shutdown = async () => {
  http.close();
  await worker.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
console.log('gcms worker started');
