import { Queue } from 'bullmq';
import { QUEUE_NAME } from './constants';

let queue: Queue | null = null;

function connection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password || undefined,
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  };
}

export function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: connection(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000, attempts: 1 },
    });
    queue.on('error', () => {
      /* surfaced through dispatch failures; avoid crashing the CMS when Redis is down */
    });
  }
  return queue;
}

export async function closeQueue() {
  if (queue) await queue.close();
  queue = null;
}

/**
 * BullMQ waits for the Redis connection to become ready before running a
 * command, which would hang a publish request for as long as Redis is down.
 * Queue calls are bounded instead: on timeout the durable intent simply stays
 * undispatched and the scheduler retries.
 */
export function withQueueTimeout<T>(p: Promise<T>, ms = Number(process.env.GCMS_QUEUE_TIMEOUT_MS ?? 2000)): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`queue unavailable (no response from Redis within ${ms} ms)`)), ms);
  });
  p.catch(() => {});
  return Promise.race([p, t]).finally(() => clearTimeout(timer)) as Promise<T>;
}
