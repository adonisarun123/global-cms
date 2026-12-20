// Phase 6: controlled write-back of CMS-owned fields to an external database.
// The source uses the other engine from the CMS profile.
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
const PG = { host: process.env.PGHOST ?? '127.0.0.1', port: +(process.env.PGPORT ?? 5432) };
const MY = { host: process.env.MYSQL_HOST ?? '127.0.0.1', port: +(process.env.MYSQL_PORT ?? 3306) };
const PAGE = 'api::page.page';

let P, adminToken;
const ids = {};

async function adminSource() {
  if (SOURCE === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ ...PG, user: 'gcms', password: 'gcms', database: 'gcms_wb' });
    await c.connect();
    return { q: (sql, p) => c.query(sql, p).then((r) => r.rows), close: () => c.end() };
  }
  const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
  const c = await mysql.createConnection({ ...MY, user: 'root', password: process.env.MYSQL_ROOT_PASSWORD ?? 'gcms-root', database: 'gcms_wb', allowPublicKeyRetrieval: true });
  return { q: (sql, p) => c.query(sql, p).then(([r]) => r), close: () => c.end() };
}
const ph = (i) => (SOURCE === 'postgres' ? `$${i}` : '?');

async function createSource() {
  const rows = [
    [1, 'Physiotherapy', 'Movement and rehab.', 'internal-a'],
    [2, 'Radiology', 'X-ray and MRI.', 'internal-b'],
  ];
  if (SOURCE === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ ...PG, user: 'gcms', password: 'gcms', database: 'gcms' });
    await c.connect();
    await c.query('DROP DATABASE IF EXISTS gcms_wb WITH (FORCE)');
    await c.query('DROP ROLE IF EXISTS gcms_wb_ro');
    await c.query('DROP ROLE IF EXISTS gcms_wb_rw');
    await c.query('CREATE DATABASE gcms_wb');
    await c.query("CREATE ROLE gcms_wb_ro LOGIN PASSWORD 'ro-pass'");
    await c.query("CREATE ROLE gcms_wb_rw LOGIN PASSWORD 'rw-pass'");
    await c.end();
    const a = await adminSource();
    await a.q('CREATE TABLE services (id integer PRIMARY KEY, name text NOT NULL, description text, internal_code text)');
    for (const r of rows) await a.q('INSERT INTO services VALUES ($1,$2,$3,$4)', r);
    await a.q('GRANT CONNECT ON DATABASE gcms_wb TO gcms_wb_ro, gcms_wb_rw');
    await a.q('GRANT USAGE ON SCHEMA public TO gcms_wb_ro, gcms_wb_rw');
    await a.q('GRANT SELECT ON services TO gcms_wb_ro, gcms_wb_rw');
    await a.q('GRANT UPDATE (description) ON services TO gcms_wb_rw');
    await a.close();
    process.env.TEST_WB_RO_URL = `postgres://gcms_wb_ro:ro-pass@${PG.host}:${PG.port}/gcms_wb`;
    process.env.TEST_WB_RW_URL = `postgres://gcms_wb_rw:rw-pass@${PG.host}:${PG.port}/gcms_wb`;
  } else {
    const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
    const c = await mysql.createConnection({ ...MY, user: 'root', password: process.env.MYSQL_ROOT_PASSWORD ?? 'gcms-root', allowPublicKeyRetrieval: true });
    await c.query('DROP DATABASE IF EXISTS gcms_wb');
    await c.query("DROP USER IF EXISTS 'gcms_wb_ro'@'%'");
    await c.query("DROP USER IF EXISTS 'gcms_wb_rw'@'%'");
    await c.query('CREATE DATABASE gcms_wb CHARACTER SET utf8mb4');
    await c.query("CREATE USER 'gcms_wb_ro'@'%' IDENTIFIED BY 'ro-pass'");
    await c.query("CREATE USER 'gcms_wb_rw'@'%' IDENTIFIED BY 'rw-pass'");
    await c.query('USE gcms_wb');
    await c.query('CREATE TABLE services (id int PRIMARY KEY, name varchar(200) NOT NULL, description text, internal_code varchar(50))');
    for (const r of rows) await c.query('INSERT INTO services VALUES (?,?,?,?)', r);
    await c.query("GRANT SELECT ON gcms_wb.services TO 'gcms_wb_ro'@'%'");
    await c.query("GRANT SELECT, UPDATE (description) ON gcms_wb.services TO 'gcms_wb_rw'@'%'");
    await c.end();
    process.env.TEST_WB_RO_URL = `mysql://gcms_wb_ro:ro-pass@${MY.host}:${MY.port}/gcms_wb?allowPublicKeyRetrieval=true`;
    process.env.TEST_WB_RW_URL = `mysql://gcms_wb_rw:rw-pass@${MY.host}:${MY.port}/gcms_wb?allowPublicKeyRetrieval=true`;
  }
}

async function sourceRow(id) {
  const a = await adminSource();
  const [r] = await a.q(`SELECT id, name, description, internal_code FROM services WHERE id = ${ph(1)}`, [id]);
  await a.close();
  return r;
}

async function mgmt(method, p, body) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function runImport() {
  const r = await mgmt('POST', `/data-sources/${ids.ds}/run`);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return waitFor(async () => {
    const s = (await mgmt('GET', `/data-sources/${ids.ds}`)).body?.data;
    return ['succeeded', 'failed', 'paused_schema_change'].includes(s?.runState) ? s : null;
  }, { label: 'import run' });
}

const pageFor = async (name) => P.strapi.documents(PAGE).findFirst({ locale: 'en', status: 'draft', filters: { title: name }, populate: { seo: true } });

async function editDescription(name, text) {
  const page = await pageFor(name);
  const { id, ...seo } = page.seo ?? {};
  await P.strapi.documents(PAGE).update({ documentId: page.documentId, locale: 'en', data: { seo: { ...seo, metaDescription: text } } });
  await P.strapi.documents(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  return page.documentId;
}

async function latestWriteback(recordId) {
  return waitFor(async () => {
    const list = (await mgmt('GET', `/data-sources/${ids.ds}/writebacks`)).body.data.filter((w) => w.sourceRecordId === String(recordId));
    return list[0] && ['applied', 'conflict', 'failed'].includes(list[0].state) ? list[0] : null;
  }, { label: 'write-back to finish' });
}

before(async () => {
  try {
    await resetDatabase();
    await flushRedis(REDIS);
    await createSource();
    P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
    adminToken = (await P.strapi.service('admin::api-token').create({ name: 'wb', type: 'full-access', lifespan: null, description: '' })).accessKey;
    const org = await P.strapi.documents('api::organization.organization').create({ data: { name: 'Org', slug: 'org' } });
    const site = await P.strapi.documents('api::site.site').create({ data: { name: 'Site', siteKey: 'site', organization: org.documentId, baseUrl: 'https://site.example', defaultLocale: 'en' } });
    ids.site = site.documentId;
    const ds = await P.strapi.documents('api::data-source.data-source').create({
      data: {
        name: 'Services with write-back',
        site: site.documentId,
        engine: SOURCE,
        secretRef: 'env:TEST_WB_RO_URL',
        relationName: 'services',
        idColumn: 'id',
        targetContentType: 'page',
        fieldMapping: { title: 'name', slug: 'name', body: { template: '{name}' }, 'seo.metaDescription': 'description' },
        locale: 'en',
        autoPublish: true,
        deletePolicy: 'keep',
        enabled: true,
        writeBack: { enabled: true, secretRef: 'env:TEST_WB_RW_URL', fields: ['seo.metaDescription'] },
      },
    });
    ids.ds = ds.documentId;
    const run = await runImport();
    assert.equal(run.runState, 'succeeded', run.lastRunMessage);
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
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  }
});

test(`[cms=${ENGINE}, source=${SOURCE}] publishing a CMS-owned field writes only that column of that row`, async () => {
  const before = await sourceRow(1);
  await editDescription('Physiotherapy', 'Rehabilitation after injury and surgery.');
  const wb = await latestWriteback(1);
  assert.equal(wb.state, 'applied', wb.lastError);
  const after = await sourceRow(1);
  assert.equal(after.description, 'Rehabilitation after injury and surgery.');
  assert.equal(after.name, before.name);
  assert.equal(after.internal_code, before.internal_code);
  assert.equal((await sourceRow(2)).description, 'X-ray and MRI.', 'other rows untouched');
});

test('re-importing keeps the CMS-owned value and reports no conflict', async () => {
  const run = await runImport();
  assert.equal(run.runState, 'succeeded', run.lastRunMessage);
  assert.equal(run.lastRunStats.conflicts, 0);
  assert.equal((await pageFor('Physiotherapy')).seo.metaDescription, 'Rehabilitation after injury and surgery.');
});

test('a change made directly in the source is a conflict: neither side is overwritten', async () => {
  const a = await adminSource();
  await a.q(`UPDATE services SET description = ${ph(1)} WHERE id = 2`, ['Changed by the clinic system.']);
  await a.close();
  const run = await runImport();
  assert.equal(run.lastRunStats.conflicts, 1);
  assert.match(run.lastRunMessage, /CMS-owned column\(s\) description/);
  assert.equal((await pageFor('Radiology')).seo.metaDescription, 'X-ray and MRI.', 'import did not overwrite the CMS');

  await editDescription('Radiology', 'Imaging services.');
  const wb = await latestWriteback(2);
  assert.equal(wb.state, 'conflict');
  assert.equal(wb.current.description, 'Changed by the clinic system.');
  assert.equal((await sourceRow(2)).description, 'Changed by the clinic system.', 'source change preserved');

  // A person resolves it by letting the CMS value win; the queued write then applies.
  const res = await mgmt('POST', `/data-sources/${ids.ds}/records/2/resolve`, { resolution: 'overwrite_source' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const applied = await waitFor(async () => {
    const w = (await mgmt('GET', `/data-sources/${ids.ds}/writebacks`)).body.data.find((x) => x.documentId === wb.documentId);
    return w.state === 'applied' ? w : null;
  }, { label: 'resolved write applied' });
  assert.equal(applied.state, 'applied');
  assert.equal((await sourceRow(2)).description, 'Imaging services.');
});

test('the write credential can only change the owned column', async () => {
  const url = process.env.TEST_WB_RW_URL;
  if (SOURCE === 'postgres') {
    const { Client } = require(require.resolve('pg', { paths: [cmsDir] }));
    const c = new Client({ connectionString: url });
    await c.connect();
    await assert.rejects(c.query("UPDATE services SET name = 'x' WHERE id = 1"), /permission denied/);
    await assert.rejects(c.query('DELETE FROM services WHERE id = 1'), /permission denied/);
    await c.end();
  } else {
    const mysql = require(require.resolve('mysql2/promise', { paths: [cmsDir] }));
    const c = await mysql.createConnection({ uri: url.replace('?allowPublicKeyRetrieval=true', ''), allowPublicKeyRetrieval: true });
    await assert.rejects(c.query("UPDATE services SET name = 'x' WHERE id = 1"), /denied/);
    await assert.rejects(c.query('DELETE FROM services WHERE id = 1'), /denied/);
    await c.end();
  }
});

test('write-back is refused for templated, id or slug fields', async () => {
  const bad = await P.strapi.documents('api::data-source.data-source').create({
    data: {
      name: 'bad wb',
      site: ids.site,
      engine: SOURCE,
      secretRef: 'env:TEST_WB_RO_URL',
      relationName: 'services',
      idColumn: 'id',
      targetContentType: 'page',
      fieldMapping: { title: 'name', slug: 'name', body: { template: '{name}' } },
      enabled: true,
      writeBack: { enabled: true, secretRef: 'env:TEST_WB_RW_URL', fields: ['body', 'slug'] },
    },
  });
  const r = await mgmt('POST', `/data-sources/${bad.documentId}/run`);
  assert.equal(r.status, 422);
  assert.ok(r.body.data.problems.some((p) => /templates cannot be written back/.test(p)));
  assert.ok(r.body.data.problems.some((p) => /slug cannot be written back/.test(p)));
});
