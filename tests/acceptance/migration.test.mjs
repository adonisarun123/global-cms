// EXT-17 engine migration and EXT-18 full restore: build a representative
// dataset on this run's engine, migrate it to the other engine with
// scripts/engine-migrate.mjs, then run the editorial and delivery workflow on
// the migrated installation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENGINE, root, dbEnv, TEST_SECRETS, resetDatabase, flushRedis, startMockSite, startPlatform, waitFor, uploadTestImage } from './harness.mjs';

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require(path.join(root, 'packages/delivery-client/dist/webhook.js'));
const { migrate } = await import(path.join(root, 'scripts/engine-migrate.mjs'));
const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/1';
const WORKER_TOKEN = 'test-worker-token-0123456789abcdef';
const SECRET = 'migration-site-secret';
const TARGET = ENGINE === 'postgres' ? 'mysql' : 'postgres';
const PAGE = 'api::page.page';
const ARTICLE = 'api::article.article';

let P, mock, token, key;
const ids = {};
const before_ = {};

const docs = (uid) => P.strapi.documents(uid);
async function mgmt(method, p, body) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function delivery(p) {
  const res = await fetch(`${P.cmsUrl}/api/delivery/v1${p}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function stop() {
  await P.worker.close();
  await P.strapi.destroy();
  P = null;
}
const strip = (d) => {
  const { publishedAt, updatedAt, coverImage, ...rest } = d;
  return { ...rest, coverImage: coverImage ? { ...coverImage, url: new URL(coverImage.url).pathname } : null };
};

before(async () => {
  try {
    process.env.TEST_MIGRATION_SECRET = SECRET;
    await resetDatabase(ENGINE, 'gcms_test');
    await resetDatabase(TARGET, 'gcms_migrated');
    await flushRedis(REDIS);
    mock = await startMockSite({ secret: SECRET, verifySignature: verifyWebhookSignature });
    P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
    token = (await P.strapi.service('admin::api-token').create({ name: 'migration', type: 'full-access', lifespan: null, description: '' })).accessKey;

    const org = await docs('api::organization.organization').create({ data: { name: 'Hospital Group', slug: 'hospital-group' } });
    const site = await docs('api::site.site').create({ data: { name: 'Hospital', siteKey: 'hospital', organization: org.documentId, baseUrl: mock.url, defaultLocale: 'en' } });
    ids.site = site.documentId;
    await docs('api::destination.destination').create({ data: { name: 'Hospital Next', site: site.documentId, connector: 'nextjs', enabled: true, secretRef: 'env:TEST_MIGRATION_SECRET', config: { revalidateUrl: `${mock.url}/api/gcms/revalidate` } } });
    key = (await mgmt('POST', `/sites/${site.documentId}/rotate-keys`)).body.data.deliveryKey;

    const img = await uploadTestImage(P.strapi, { alt: 'Ward', color: [10, 20, 240] });
    ids.imageFile = path.join(root, 'apps/cms/public', img.url);
    const page = await docs(PAGE).create({ locale: 'en', data: { title: 'Cardiology', slug: 'cardiology', body: '## Heart care\n\nÜber 20 Ärzte — 心臓', site: site.documentId, coverImage: img.id, seo: { metaTitle: 'Cardiology', metaDescription: 'Heart', noIndex: false } } });
    await docs(PAGE).update({ documentId: page.documentId, locale: 'hi', data: { title: 'हृदय रोग विभाग', slug: 'cardiology', body: 'हृदय की देखभाल', site: site.documentId } });
    await docs(PAGE).publish({ documentId: page.documentId, locale: '*' });
    await docs(PAGE).update({ documentId: page.documentId, locale: 'en', data: { title: 'Cardiology department' } });
    await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
    await docs(PAGE).update({ documentId: page.documentId, locale: 'en', data: { body: 'Unpublished draft edit' } });
    ids.page = page.documentId;
    const art = await docs(ARTICLE).create({ locale: 'en', data: { title: 'New wing opens', slug: 'new-wing', body: 'Opening 2027', excerpt: 'Big news', publishedDate: '2026-12-01', site: site.documentId } });
    await docs(ARTICLE).publish({ documentId: art.documentId, locale: 'en' });
    ids.article = art.documentId;
    await waitFor(async () => {
      const pubs = (await mgmt('GET', `/content/page/${page.documentId}/publications`)).body.data;
      return pubs.length === 2 && pubs.every((p) => p.state === 'verified_live');
    }, { label: 'source deliveries settled' });

    before_.en = (await delivery('/pages/cardiology?locale=en')).body.data;
    before_.hi = (await delivery('/pages/cardiology?locale=hi')).body.data;
    before_.article = (await delivery('/articles/new-wing')).body.data;
    before_.revisions = (await mgmt('GET', `/content/page/${page.documentId}/revisions?locale=en`)).body.data;
    before_.pubs = (await mgmt('GET', `/content/page/${page.documentId}/publications`)).body.data;
    before_.draft = (await docs(PAGE).findOne({ documentId: page.documentId, locale: 'en', status: 'draft' })).body;
    await stop();
  } catch (err) {
    console.error('SETUP FAILED', err);
    throw err;
  }
});

after(async () => {
  try {
    if (P) await stop();
    mock?.server?.close();
  } finally {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  }
});

test(`EXT-17 migrate ${ENGINE} -> ${TARGET}: content, versions, locales, media and keys survive`, { timeout: 240000 }, async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcms-migration-'));
  const sourceEnv = { ...dbEnv(ENGINE, 'gcms_test'), ...TEST_SECRETS, REDIS_URL: REDIS };
  const targetEnv = { ...dbEnv(TARGET, 'gcms_migrated'), ...TEST_SECRETS, REDIS_URL: REDIS };
  // Remove the binary after export would normally happen on a new host; simulate by deleting it before import.
  const realExists = fs.existsSync(ids.imageFile);
  assert.ok(realExists, 'uploaded image exists on disk before migration');
  const origCopy = fs.readFileSync(ids.imageFile);
  const res = await migrate({ sourceEnv, targetEnv, workdir, beforeImport: () => fs.rmSync(ids.imageFile) });
  const bad = res.report.filter((r) => !r.ok);
  assert.deepEqual(bad, [], 'row counts match on every content table');
  assert.ok(res.report.length > 15, `compared ${res.report.length} tables`);
  assert.ok(fs.existsSync(ids.imageFile), 'media binary restored from the archive');
  assert.deepEqual(fs.readFileSync(ids.imageFile), origCopy);

  P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN, engine: TARGET, dbName: 'gcms_migrated' });
  token = (await P.strapi.service('admin::api-token').create({ name: 'after-migration', type: 'full-access', lifespan: null, description: '' })).accessKey;
  assert.equal((await mgmt('GET', '/health')).body.data.database, TARGET);

  // Delivery output is identical, including revisions (content-addressed) and locales; the old key still works.
  const en = await delivery('/pages/cardiology?locale=en');
  assert.equal(en.status, 200, 'delivery key survived migration');
  assert.deepEqual(strip(en.body.data), strip(before_.en));
  assert.deepEqual(strip((await delivery('/pages/cardiology?locale=hi')).body.data), strip(before_.hi));
  assert.deepEqual(strip((await delivery('/articles/new-wing')).body.data), strip(before_.article));
  const img = await fetch(en.body.data.coverImage.url);
  assert.equal(img.status, 200);

  // Version history, publication history and the unpublished draft are preserved.
  assert.deepEqual((await mgmt('GET', `/content/page/${ids.page}/revisions?locale=en`)).body.data.map((r) => [r.revision, r.current]), before_.revisions.map((r) => [r.revision, r.current]));
  const pubs = (await mgmt('GET', `/content/page/${ids.page}/publications`)).body.data;
  assert.deepEqual(pubs.map((p) => [p.locale, p.generation, p.state, p.revision]).sort(), before_.pubs.map((p) => [p.locale, p.generation, p.state, p.revision]).sort());
  const draft = await docs(PAGE).findOne({ documentId: ids.page, locale: 'en', status: 'draft' });
  assert.equal(draft.body, 'Unpublished draft edit');
});

test(`EXT-18 the restored ${TARGET} installation supports editing, publishing, delivery and rollback`, async () => {
  assert.ok(P, 'migrated platform running');
  await docs(PAGE).publish({ documentId: ids.page, locale: 'en' });
  const next = await waitFor(async () => {
    const p = (await mgmt('GET', `/content/page/${ids.page}/publications`)).body.data.find((x) => x.locale === 'en');
    return p?.generation === 3 && p.state === 'verified_live' ? p : null;
  }, { label: 'publish after migration reaches the site', timeout: 30000 });
  assert.equal(mock.state.pages.get('/cardiology').revision, next.revision, 'generation counter continued, no duplicate generation');
  assert.equal((await delivery('/pages/cardiology')).body.data.body, 'Unpublished draft edit');
  const rb = await mgmt('POST', `/content/page/${ids.page}/rollback`, { locale: 'en', revision: before_.en.revision });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  assert.equal((await delivery('/pages/cardiology')).body.data.revision, before_.en.revision);
});
