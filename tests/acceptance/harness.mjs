// Acceptance harness: boots the real CMS (in-process Strapi, compiled build),
// the real connector worker, and a mock website that behaves like a Next.js
// destination (signed revalidation + rendered gcms-revision marker).
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, '../..');
const cmsDir = path.join(root, 'apps/cms');

export const ENGINE = process.env.GCMS_DB ?? 'postgres';

export const dbEnv = (engine = ENGINE, name = 'gcms_test') =>
  ({
    postgres: { DATABASE_CLIENT: 'postgres', DATABASE_HOST: process.env.PGHOST ?? '127.0.0.1', DATABASE_PORT: process.env.PGPORT ?? '5432', DATABASE_NAME: name, DATABASE_USERNAME: 'gcms', DATABASE_PASSWORD: 'gcms' },
    mysql: { DATABASE_CLIENT: 'mysql', DATABASE_HOST: process.env.MYSQL_HOST ?? '127.0.0.1', DATABASE_PORT: process.env.MYSQL_PORT ?? '3306', DATABASE_NAME: name, DATABASE_USERNAME: 'gcms', DATABASE_PASSWORD: 'gcms', DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' },
  })[engine];
const DB = dbEnv();

/** Drop and recreate the test database so each run starts from an empty CMS. */
export async function resetDatabase(engine = ENGINE, name = 'gcms_test') {
  if (!/^[a-z_]+$/.test(name)) throw new Error('bad db name');
  const DB = dbEnv(engine, name);
  if (engine === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ host: DB.DATABASE_HOST, port: +DB.DATABASE_PORT, user: 'gcms', password: 'gcms', database: 'gcms' });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${name}`);
    await c.end();
  } else {
    const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
    const c = await mysql.createConnection({ host: DB.DATABASE_HOST, port: +DB.DATABASE_PORT, user: 'root', password: process.env.MYSQL_ROOT_PASSWORD ?? 'gcms-root', allowPublicKeyRetrieval: true });
    await c.query(`DROP DATABASE IF EXISTS ${name}`);
    await c.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    await c.query(`GRANT ALL PRIVILEGES ON ${name}.* TO 'gcms'@'%'`);
    await c.end();
  }
}

export async function flushRedis(url) {
  const { Queue } = require(require.resolve('bullmq', { paths: [path.join(root, 'apps/worker')] }));
  const { redisConnection } = require(path.join(root, 'apps/worker/dist/index.js'));
  const q = new Queue('gcms-publications', { connection: redisConnection(url) });
  await q.obliterate({ force: true });
  await q.close();
}

/** A website that renders platform content (stands in for a Next.js site). */
export function startMockSite({ secret, verifySignature }) {
  const state = {
    pages: new Map(), // path -> { revision, title }
    received: [], // webhook payloads
    failNext: 0, // respond 503 to the next N webhooks
    failAll: false,
    staleReads: 0, // serve the previous revision for N reads after an update
    previous: new Map(),
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'POST' && req.url === '/api/gcms/revalidate') {
      if (!verifySignature(secret, raw, req.headers['x-gcms-signature'])) {
        res.writeHead(401).end('bad signature');
        return;
      }
      if (state.failAll || state.failNext > 0) {
        state.failNext = Math.max(0, state.failNext - 1);
        res.writeHead(503).end('unavailable');
        return;
      }
      const body = JSON.parse(raw);
      state.received.push(body);
      for (const p of body.paths ?? []) {
        state.previous.set(p, state.pages.get(p) ?? null);
        if (body.event === 'content.publish') state.pages.set(p, { revision: body.content.revision, title: body.content.data.title });
        else state.pages.delete(p);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ revalidated: true }));
      return;
    }
    const p = decodeURI(req.url.split('?')[0]);
    let page = state.pages.has(p) ? state.pages.get(p) : null;
    if (state.staleReads > 0 && state.previous.has(p)) {
      state.staleReads--;
      page = state.previous.get(p);
    }
    if (!page) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<html><head><title>${page.title}</title><meta name="gcms-revision" content="${page.revision}"></head><body></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

export const TEST_SECRETS = {
  APP_KEYS: 'testKeyA,testKeyB',
  API_TOKEN_SALT: 'test-api-token-salt',
  ADMIN_JWT_SECRET: 'test-admin-jwt-secret',
  JWT_SECRET: 'test-jwt-secret',
  TRANSFER_TOKEN_SALT: 'test-transfer-salt',
  ENCRYPTION_KEY: 'test-encryption-key-0123456789ab',
};

export async function startPlatform({ redisUrl, workerToken, extraEnv = {}, engine = ENGINE, dbName = 'gcms_test' }) {
  Object.assign(process.env, dbEnv(engine, dbName), {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '0',
    REDIS_URL: redisUrl,
    WORKER_TOKEN: workerToken,
    GCMS_LOCALES: 'en,hi',
    GCMS_ALLOW_PRIVATE_DESTINATIONS: 'true',
    GCMS_SCHEDULER_INTERVAL_MS: '250',
    GCMS_IMPORT_MIN_INTERVAL_S: '1',
    GCMS_RETRY_BASE_MS: '150',
    GCMS_VERIFY_BASE_MS: '150',
    GCMS_MAX_ATTEMPTS: '3',
    GCMS_MAX_VERIFY_ATTEMPTS: '6',
    GCMS_LEASE_MS: '2500',
    GCMS_REDISPATCH_AFTER_MS: '1500',
    STRAPI_TELEMETRY_DISABLED: 'true',
    APP_KEYS: 'testKeyA,testKeyB',
    API_TOKEN_SALT: 'test-api-token-salt',
    ADMIN_JWT_SECRET: 'test-admin-jwt-secret',
    JWT_SECRET: 'test-jwt-secret',
    TRANSFER_TOKEN_SALT: 'test-transfer-salt',
    ENCRYPTION_KEY: 'test-encryption-key-0123456789ab',
    BROWSER: 'false',
    ...extraEnv,
  });
  const { createStrapi } = require(require.resolve('@strapi/strapi', { paths: [cmsDir] }));
  const app = createStrapi({ appDir: cmsDir, distDir: path.join(cmsDir, 'dist') });
  app.log.level = 'warn';
  await app.load();
  app.server.mount();
  await new Promise((resolve) => app.server.httpServer.listen(0, '127.0.0.1', resolve));
  const cmsUrl = `http://127.0.0.1:${app.server.httpServer.address().port}`;
  process.env.GCMS_MEDIA_BASE_URL = cmsUrl;

  const { startWorker, WorkerMetrics } = require(path.join(root, 'apps/worker/dist/index.js'));
  const logs = [];
  const workerMetrics = new WorkerMetrics();
  const newWorker = () => startWorker({ redisUrl, cmsUrl, workerToken, concurrency: 4, metrics: workerMetrics, log: (msg, meta) => logs.push({ msg, ...meta }) });
  return { strapi: app, cmsUrl, worker: newWorker(), newWorker, workerLogs: logs, workerMetrics };
}

export async function waitFor(fn, { timeout = 20000, interval = 150, label = 'condition' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** TCP proxy in front of Redis so a test can simulate a Redis outage and recovery. */
export async function startRedisProxy(targetUrl) {
  const net = await import('node:net');
  const t = new URL(targetUrl);
  const sockets = new Set();
  let down = false;
  const server = net.createServer((client) => {
    if (down) return client.destroy();
    const upstream = net.connect(Number(t.port || 6379), t.hostname);
    sockets.add(client).add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', drop).on('close', drop);
    upstream.on('error', drop).on('close', drop);
    client.pipe(upstream).pipe(client);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `redis://127.0.0.1:${server.address().port}${t.pathname}`;
  return {
    url,
    cut() {
      down = true;
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    restore() {
      down = false;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Upload a small generated PNG through Strapi's upload service; returns the file row. */
export async function uploadTestImage(strapi, { alt = 'Test image', color = [0, 128, 255] } = {}) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const zlib = await import('node:zlib');
  const crc = (buf) => {
    let c, crcVal = 0xffffffff;
    for (const b of buf) {
      c = (crcVal ^ b) & 0xff;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcVal = (crcVal >>> 8) ^ c;
    }
    return (crcVal ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const w = 8, h = 8;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(color, y * (w * 3 + 1) + 1 + x * 3);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const file = path.join(os.tmpdir(), `gcms-test-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
  fs.writeFileSync(file, png);
  const [row] = await strapi.plugin('upload').service('upload').upload({
    data: { fileInfo: { alternativeText: alt, name: path.basename(file) } },
    files: { filepath: file, originalFilename: path.basename(file), mimetype: 'image/png', size: png.length },
  });
  return row;
}
