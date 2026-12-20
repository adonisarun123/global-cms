// Phase 5 acceptance: read-only import from an external MySQL/PostgreSQL table.
// The source database uses the *other* engine from the CMS profile, so both
// source drivers are exercised across the two CI legs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ENGINE, root, resetDatabase, flushRedis, startPlatform, waitFor } from './harness.mjs';

const require = createRequire(import.meta.url);
const cmsDir = path.join(root, 'apps/cms');
const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/1';
const WORKER_TOKEN = 'test-worker-token-0123456789abcdef';
const SOURCE = ENGINE === 'postgres' ? 'mysql' : 'postgres';

let P;
let adminToken;
let liveKey;
const ids = {};

/* ---------------------------------------------------------- source database */

const ROWS = [
  [1, 'Knee Surgery', 'Arthroscopic knee repair.', '1200.50'],
  [2, 'Eye Checkup', 'Full eye examination.', '80.00'],
  [3, 'Dental Cleaning', 'Scaling and polishing.', '45.25'],
];

async function adminSource() {
  if (SOURCE === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ host: process.env.PGHOST ?? '127.0.0.1', port: +(process.env.PGPORT ?? 5432), user: 'gcms', password: 'gcms', database: 'gcms_src' });
    await c.connect();
    return { q: (sql, p) => c.query(sql, p).then((r) => r.rows), close: () => c.end() };
  }
  const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
  const c = await mysql.createConnection({ host: process.env.MYSQL_HOST ?? '127.0.0.1', port: +(process.env.MYSQL_PORT ?? 3306), user: 'root', password: process.env.MYSQL_ROOT_PASSWORD ?? 'gcms-root', database: 'gcms_src', allowPublicKeyRetrieval: true });
  return { q: (sql, p) => c.query(sql, p).then(([r]) => r), close: () => c.end() };
}

async function createSource() {
  if (SOURCE === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ host: process.env.PGHOST ?? '127.0.0.1', port: +(process.env.PGPORT ?? 5432), user: 'gcms', password: 'gcms', database: 'gcms' });
    await c.connect();
    await c.query('DROP DATABASE IF EXISTS gcms_src WITH (FORCE)');
    await c.query('DROP ROLE IF EXISTS gcms_ro');
    await c.query('CREATE DATABASE gcms_src');
    await c.query("CREATE ROLE gcms_ro LOGIN PASSWORD 'ro-pass'");
    await c.end();
    const a = await adminSource();
    await a.q('CREATE TABLE services (id integer PRIMARY KEY, name text NOT NULL, description text, price numeric(10,2))');
    for (const r of ROWS) await a.q('INSERT INTO services VALUES ($1,$2,$3,$4)', r);
    await a.q('GRANT CONNECT ON DATABASE gcms_src TO gcms_ro');
    await a.q('GRANT USAGE ON SCHEMA public TO gcms_ro');
    await a.q('GRANT SELECT ON services TO gcms_ro');
    await a.close();
    process.env.TEST_SRC_URL = `postgres://gcms_ro:ro-pass@${process.env.PGHOST ?? '127.0.0.1'}:${process.env.PGPORT ?? 5432}/gcms_src`;
  } else {
    const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
    const c = await mysql.createConnection({ host: process.env.MYSQL_HOST ?? '127.0.0.1', port: +(process.env.MYSQL_PORT ?? 3306), user: 'root', password: process.env.MYSQL_ROOT_PASSWORD ?? 'gcms-root', allowPublicKeyRetrieval: true });
    await c.query('DROP DATABASE IF EXISTS gcms_src');
    await c.query("DROP USER IF EXISTS 'gcms_ro'@'%'");
    await c.query('CREATE DATABASE gcms_src CHARACTER SET utf8mb4');
    await c.query("CREATE USER 'gcms_ro'@'%' IDENTIFIED BY 'ro-pass'");
    await c.query("GRANT SELECT ON gcms_src.* TO 'gcms_ro'@'%'");
    await c.end();
    const a = await adminSource();
    await a.q('CREATE TABLE services (id int PRIMARY KEY, name varchar(200) NOT NULL, description text, price decimal(10,2))');
    for (const r of ROWS) await a.q('INSERT INTO services VALUES (?,?,?,?)', r);
    await a.close();
    process.env.TEST_SRC_URL = `mysql://gcms_ro:ro-pass@${process.env.MYSQL_HOST ?? '127.0.0.1'}:${process.env.MYSQL_PORT ?? 3306}/gcms_src?allowPublicKeyRetrieval=true`;
  }
}

async function sourceSnapshot() {
  const a = await adminSource();
  const rows = await a.q('SELECT id, name, description, price FROM services ORDER BY id');
  await a.close();
  return JSON.stringify(rows.map((r) => [Number(r.id), r.name, r.description ?? r.summary, String(r.price)]));
}

/* ---------------------------------------------------------------- platform */

async function mgmt(method, p, body) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, {
    method,
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function delivery(p) {
  const res = await fetch(`${P.cmsUrl}/api/delivery/v1${p}`, { headers: { authorization: `Bearer ${liveKey}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function runImport(id = ids.ds) {
  const r = await mgmt('POST', `/data-sources/${id}/run`);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return waitFor(
    async () => {
      const s = await mgmt('GET', `/data-sources/${id}`);
      return ['succeeded', 'failed', 'paused_schema_change'].includes(s.body?.data?.runState) ? s.body.data : null;
    },
    { label: 'import run to finish' },
  );
}

before(async () => {
  try {
    await resetDatabase();
    await flushRedis(REDIS);
    await createSource();
    P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
    adminToken = (await P.strapi.service('admin::api-token').create({ name: 'import-acceptance', type: 'full-access', lifespan: null, description: '' })).accessKey;
    const org = await P.strapi.documents('api::organization.organization').create({ data: { name: 'Clinic Group', slug: 'clinic-group' } });
    const site = await P.strapi.documents('api::site.site').create({ data: { name: 'Clinic', siteKey: 'clinic', organization: org.documentId, baseUrl: 'https://clinic.example', defaultLocale: 'en' } });
    ids.site = site.documentId;
    const keys = await mgmt('POST', `/sites/${site.documentId}/rotate-keys`);
    liveKey = keys.body.data.deliveryKey;
    const ds = await P.strapi.documents('api::data-source.data-source').create({
      data: {
        name: 'Service catalogue',
        site: site.documentId,
        engine: SOURCE,
        secretRef: 'env:TEST_SRC_URL',
        relationName: 'services',
        idColumn: 'id',
        targetContentType: 'page',
        fieldMapping: {
          title: 'name',
          slug: 'name',
          body: { template: '## {name}\n\n{description}\n\nPrice: {price}' },
          'seo.metaDescription': 'description',
        },
        locale: 'en',
        autoPublish: true,
        deletePolicy: 'unpublish',
        enabled: true,
        mappingVersion: 1,
      },
    });
    ids.ds = ds.documentId;
  } catch (err) {
    console.error('SETUP FAILED', err);
    throw err;
  }
});

after(async () => {
  try {
    await P?.worker?.close();
    await P?.strapi?.destroy();
  } finally {
    setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  }
});

test(`EXT-14 [cms=${ENGINE}, source=${SOURCE}] import reads with a read-only user and never changes the source`, async () => {
  const before = await sourceSnapshot();
  const run = await runImport();
  assert.equal(run.runState, 'succeeded', run.lastRunMessage);
  assert.equal(run.lastRunStats.created, 3);
  const page = await delivery('/pages/knee-surgery');
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.data.title, 'Knee Surgery');
  assert.match(page.body.data.body, /Price: 1200\.50/, 'decimal kept exactly');
  assert.equal(await sourceSnapshot(), before, 'source rows unchanged');
  // The credential the platform was given cannot write, so an import can never alter the source.
  const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
  if (SOURCE === 'postgres') {
    const c = new Client({ connectionString: process.env.TEST_SRC_URL });
    await c.connect();
    await assert.rejects(c.query("UPDATE services SET name = 'x' WHERE id = 1"), /permission denied/);
    await c.end();
  } else {
    const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
    const c = await mysql.createConnection({ uri: process.env.TEST_SRC_URL.replace('?allowPublicKeyRetrieval=true', ''), allowPublicKeyRetrieval: true });
    await assert.rejects(c.query("UPDATE services SET name = 'x' WHERE id = 1"), /denied/);
    await c.end();
  }
});

test('EXT-15 rerunning an import is idempotent and picks up changed rows', async () => {
  const again = await runImport();
  assert.equal(again.runState, 'succeeded');
  assert.equal(again.lastRunStats.created, 0);
  assert.equal(again.lastRunStats.unchanged, 3);
  const all = await P.strapi.documents('api::page.page').findMany({ locale: 'en', filters: { site: { documentId: ids.site } } });
  assert.equal(all.length, 3, 'no duplicates after rerun');

  const a = await adminSource();
  await a.q(SOURCE === 'postgres' ? 'UPDATE services SET description = $1 WHERE id = 2' : 'UPDATE services SET description = ? WHERE id = 2', ['Full eye examination with retina scan.']);
  await a.close();
  const changed = await runImport();
  assert.equal(changed.lastRunStats.updated, 1);
  assert.equal(changed.lastRunStats.unchanged, 2);
  const page = await delivery('/pages/eye-checkup');
  assert.match(page.body.data.body, /retina scan/);
  assert.equal(page.body.data.seo.metaDescription, 'Full eye examination with retina scan.');
});

test('rows deleted at the source are unpublished, not duplicated or left live', async () => {
  const a = await adminSource();
  await a.q('DELETE FROM services WHERE id = 3');
  await a.close();
  const run = await runImport();
  assert.equal(run.runState, 'succeeded');
  assert.equal(run.lastRunStats.removed, 1);
  assert.equal((await delivery('/pages/dental-cleaning')).status, 404);
  assert.equal((await delivery('/pages/knee-surgery')).status, 200);
});

test('EXT-12 a renamed source column pauses the import with an actionable error and changes nothing', async () => {
  const a = await adminSource();
  await a.q('ALTER TABLE services RENAME COLUMN description TO summary');
  await a.close();
  const run = await runImport();
  assert.equal(run.runState, 'paused_schema_change');
  assert.match(run.lastRunMessage, /"description" no longer exist/);
  assert.match(run.lastRunMessage, /summary/);
  const page = await delivery('/pages/eye-checkup');
  assert.equal(page.status, 200, 'existing content stays live');
  assert.match(page.body.data.body, /retina scan/);
});

test('an unsafe mapping is refused before any connection is made', async () => {
  const bad = await P.strapi.documents('api::data-source.data-source').create({
    data: { name: 'bad', site: ids.site, engine: SOURCE, secretRef: 'env:TEST_SRC_URL', relationName: 'services; DROP TABLE services', idColumn: 'id', targetContentType: 'page', fieldMapping: { title: 'name' }, enabled: true },
  });
  const r = await mgmt('POST', `/data-sources/${bad.documentId}/run`);
  assert.equal(r.status, 422);
  assert.ok(r.body.data.problems.some((p) => /relationName/.test(p)));
  assert.ok(r.body.data.problems.some((p) => /slug is required/.test(p)));
});

test('scheduled imports run on their interval without a manual trigger', async () => {
  const ds = await P.strapi.documents('api::data-source.data-source').create({
    data: {
      name: 'Scheduled articles',
      site: ids.site,
      engine: SOURCE,
      secretRef: 'env:TEST_SRC_URL',
      relationName: 'services',
      idColumn: 'id',
      targetContentType: 'article',
      fieldMapping: { title: 'name', slug: 'name', body: { template: '{summary}' } },
      locale: 'en',
      autoPublish: true,
      deletePolicy: 'keep',
      enabled: true,
      scheduleEverySeconds: 1,
    },
  });
  const first = await waitFor(async () => {
    const s = (await mgmt('GET', `/data-sources/${ds.documentId}`)).body.data;
    return s.runState === 'succeeded' ? s : null;
  }, { label: 'first scheduled run' });
  assert.equal(first.lastRunStats.created, 2);
  const second = await waitFor(async () => {
    const s = (await mgmt('GET', `/data-sources/${ds.documentId}`)).body.data;
    return s.runState === 'succeeded' && new Date(s.lastRunAt) > new Date(first.lastRunAt) ? s : null;
  }, { label: 'second scheduled run' });
  assert.equal(second.lastRunStats.unchanged, 2, 'scheduled reruns are idempotent');
  const arts = await P.strapi.documents('api::article.article').findMany({ locale: 'en', status: 'published' });
  assert.equal(arts.length, 2);
  await P.strapi.documents('api::data-source.data-source').update({ documentId: ds.documentId, data: { enabled: false } });
});
