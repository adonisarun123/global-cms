import { diagnostics } from './publishing';
import { safeEqual } from './keys';

/**
 * Prometheus metrics for the CMS (GET /metrics, text exposition format).
 *
 * Protected by GCMS_METRICS_TOKEN (Authorization: Bearer ...). When the token is
 * not set the endpoint is disabled (404), so nothing is exposed by default.
 * State gauges are read from the database at scrape time, so they are correct
 * across any number of CMS replicas; request counters are per process.
 */
const s = () => (globalThis as any).strapi as any;

const requests = new Map<string, number>();
const durationSum = new Map<string, number>();
const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const durationBuckets = new Map<string, number[]>();

function routeGroup(path: string): string | null {
  if (path.startsWith('/api/delivery/')) return 'delivery';
  if (path.startsWith('/api/platform/')) return 'platform';
  if (path.startsWith('/api/internal/')) return 'internal';
  if (path.startsWith('/gcms/')) return 'admin_publishing';
  return null;
}

/** Koa middleware: counts and times API requests by route group and status class. */
export function requestMetrics() {
  return async (ctx: any, next: () => Promise<void>) => {
    const group = routeGroup(ctx.path);
    if (!group) return next();
    const start = process.hrtime.bigint();
    try {
      await next();
    } finally {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const key = `${group}|${Math.floor((ctx.status ?? 500) / 100)}xx`;
      requests.set(key, (requests.get(key) ?? 0) + 1);
      durationSum.set(group, (durationSum.get(group) ?? 0) + seconds);
      const b = durationBuckets.get(group) ?? new Array(BUCKETS.length + 1).fill(0);
      for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]) b[i]++;
      b[BUCKETS.length]++;
      durationBuckets.set(group, b);
    }
  };
}

const esc = (v: string) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

class Out {
  lines: string[] = [];
  metric(name: string, type: string, help: string) {
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  }
  sample(name: string, value: number, labels: Record<string, string> = {}) {
    const l = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(',');
    this.lines.push(`${name}${l ? `{${l}}` : ''} ${Number.isFinite(value) ? value : 0}`);
  }
}

async function countBy(uid: string, attr: string) {
  const meta = s().db.metadata.get(uid);
  const column = meta.attributes[attr]?.columnName ?? attr.replace(/[A-Z]/g, (m: string) => `_${m.toLowerCase()}`);
  const rows = await s().db.connection(meta.tableName).select(column).count({ n: '*' }).groupBy(column);
  return rows.map((r: any) => [String(r[column] ?? 'none'), Number(r.n)] as const);
}

export async function renderMetrics(): Promise<string> {
  const o = new Out();
  const d = await diagnostics();

  o.metric('gcms_publications', 'gauge', 'Publication outbox entries by state.');
  // Every state is always exported (0 when empty) so alerts on absent series are not needed.
  const pubStates = s().db.metadata.get('api::publication.publication').attributes.state.enum as string[];
  for (const st of pubStates) o.sample('gcms_publications', d.publications[st] ?? 0, { state: st });
  o.metric('gcms_publications_needs_action', 'gauge', 'Publications that need a person (failed or verification unavailable).');
  o.sample('gcms_publications_needs_action', d.needsAction);
  o.metric('gcms_publication_oldest_pending_seconds', 'gauge', 'Age of the oldest publication not yet delivered.');
  o.sample('gcms_publication_oldest_pending_seconds', d.oldestPendingSeconds);

  o.metric('gcms_queue_up', 'gauge', '1 when the job queue (Redis) answers.');
  o.sample('gcms_queue_up', d.ok ? 1 : 0);
  o.metric('gcms_queue_jobs', 'gauge', 'Queue jobs by state.');
  if (!('error' in d.queue)) for (const [st, n] of Object.entries(d.queue)) o.sample('gcms_queue_jobs', Number(n), { state: st });

  o.metric('gcms_destinations_unhealthy', 'gauge', 'Destinations whose last health check failed.');
  o.sample('gcms_destinations_unhealthy', d.unhealthyDestinations.length);

  const groups: Array<[string, string, string, string]> = [
    ['gcms_approvals', 'api::approval.approval', 'state', 'Review requests by state.'],
    ['gcms_writebacks', 'api::writeback.writeback', 'state', 'Controlled write-backs by state.'],
    ['gcms_data_sources', 'api::data-source.data-source', 'runState', 'Data sources by run state.'],
  ];
  for (const [name, uid, attr, help] of groups) {
    o.metric(name, 'gauge', help);
    try {
      for (const [st, n] of await countBy(uid, attr)) o.sample(name, n, { state: st });
    } catch {
      /* table may not exist yet on a fresh install */
    }
  }

  o.metric('gcms_http_requests_total', 'counter', 'API requests handled by this process, by route group and status class.');
  for (const [key, n] of requests) {
    const [group, status] = key.split('|');
    o.sample('gcms_http_requests_total', n, { group, status });
  }
  o.metric('gcms_http_request_duration_seconds', 'histogram', 'API request duration by route group (this process).');
  for (const [group, b] of durationBuckets) {
    BUCKETS.forEach((le, i) => o.sample('gcms_http_request_duration_seconds_bucket', b[i], { group, le: String(le) }));
    o.sample('gcms_http_request_duration_seconds_bucket', b[BUCKETS.length], { group, le: '+Inf' });
    o.sample('gcms_http_request_duration_seconds_sum', durationSum.get(group) ?? 0, { group });
    o.sample('gcms_http_request_duration_seconds_count', b[BUCKETS.length], { group });
  }

  const mem = process.memoryUsage();
  o.metric('process_resident_memory_bytes', 'gauge', 'Resident memory size in bytes.');
  o.sample('process_resident_memory_bytes', mem.rss);
  o.metric('process_uptime_seconds', 'gauge', 'Process uptime.');
  o.sample('process_uptime_seconds', Math.round(process.uptime()));
  return o.lines.join('\n') + '\n';
}

export function registerMetrics(strapi: any) {
  strapi.server.use(requestMetrics());
  strapi.server.router.get('/metrics', async (ctx: any) => {
    const token = process.env.GCMS_METRICS_TOKEN;
    if (!token) {
      ctx.status = 404;
      return;
    }
    const given = String(ctx.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!given || !safeEqual(given, token)) {
      ctx.status = 401;
      ctx.body = 'unauthorized';
      return;
    }
    ctx.set('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    ctx.set('cache-control', 'no-store');
    ctx.body = await renderMetrics();
  });
}
