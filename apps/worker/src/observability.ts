import http from 'node:http';
import type { Worker } from 'bullmq';

/**
 * Worker health and Prometheus metrics on a small HTTP server
 * (WORKER_HTTP_PORT, default 9464):
 *   GET /healthz  200 when the queue connection is up, 503 otherwise
 *   GET /metrics  job counters and durations for this worker process
 * Set WORKER_METRICS_TOKEN to require "Authorization: Bearer <token>" on /metrics.
 */
const BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60];

export class WorkerMetrics {
  jobs = new Map<string, number>();
  sum = new Map<string, number>();
  buckets = new Map<string, number[]>();
  queueUp = false;

  record(name: string, outcome: string, seconds: number) {
    const key = `${name}|${outcome}`;
    this.jobs.set(key, (this.jobs.get(key) ?? 0) + 1);
    this.sum.set(name, (this.sum.get(name) ?? 0) + seconds);
    const b = this.buckets.get(name) ?? new Array(BUCKETS.length + 1).fill(0);
    for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]) b[i]++;
    b[BUCKETS.length]++;
    this.buckets.set(name, b);
  }

  render(): string {
    const l: string[] = [];
    l.push('# HELP gcms_worker_queue_up 1 when this worker is connected to the job queue.', '# TYPE gcms_worker_queue_up gauge', `gcms_worker_queue_up ${this.queueUp ? 1 : 0}`);
    l.push('# HELP gcms_worker_jobs_total Jobs finished by this worker, by job name and outcome.', '# TYPE gcms_worker_jobs_total counter');
    for (const [k, n] of this.jobs) {
      const [name, outcome] = k.split('|');
      l.push(`gcms_worker_jobs_total{job="${name}",outcome="${outcome}"} ${n}`);
    }
    l.push('# HELP gcms_worker_job_duration_seconds Job duration by job name.', '# TYPE gcms_worker_job_duration_seconds histogram');
    for (const [name, b] of this.buckets) {
      BUCKETS.forEach((le, i) => l.push(`gcms_worker_job_duration_seconds_bucket{job="${name}",le="${le}"} ${b[i]}`));
      l.push(`gcms_worker_job_duration_seconds_bucket{job="${name}",le="+Inf"} ${b[BUCKETS.length]}`);
      l.push(`gcms_worker_job_duration_seconds_sum{job="${name}"} ${this.sum.get(name) ?? 0}`);
      l.push(`gcms_worker_job_duration_seconds_count{job="${name}"} ${b[BUCKETS.length]}`);
    }
    l.push('# HELP process_resident_memory_bytes Resident memory size in bytes.', '# TYPE process_resident_memory_bytes gauge', `process_resident_memory_bytes ${process.memoryUsage().rss}`);
    return l.join('\n') + '\n';
  }
}

export function startHttp(metrics: WorkerMetrics, port: number, token?: string) {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(metrics.queueUp ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: metrics.queueUp }));
      return;
    }
    if (req.url === '/metrics') {
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(metrics.render());
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(port);
  return server;
}

export function observe(worker: Worker, metrics: WorkerMetrics) {
  worker.on('ready' as any, () => (metrics.queueUp = true));
  worker.on('error', () => (metrics.queueUp = false));
  worker.on('closed' as any, () => (metrics.queueUp = false));
}
