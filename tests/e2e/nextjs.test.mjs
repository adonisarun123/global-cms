// End-to-end: a real Next.js 16 site (examples/nextjs-site) consuming the
// delivery API and receiving signed revalidations from the platform
// (connection mode A, delivery phase 2).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { root, resetDatabase, flushRedis, startPlatform, waitFor, ENGINE } from '../acceptance/harness.mjs';

const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/2';
const WORKER_TOKEN = 'e2e-worker-token-0123456789abcdef';
const SECRET = 'nextjs-e2e-signing-secret';
let P, next, siteUrl, adminToken;
const ids = {};

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function mgmt(method, p) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${adminToken}` } });
  return res.json();
}
const latest = async (type, id) => (await mgmt('GET', `/content/${type}/${id}/publications`)).data[0];

before(async () => {
  process.env.NEXT_E2E_SECRET = SECRET;
  await resetDatabase();
  await flushRedis(REDIS);
  P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN, extraEnv: { GCMS_MAX_VERIFY_ATTEMPTS: '10' } });
  adminToken = (await P.strapi.service('admin::api-token').create({ name: 'e2e', type: 'full-access', lifespan: null, description: '' })).accessKey;
  const port = await freePort();
  siteUrl = `http://127.0.0.1:${port}`;
  const d = (uid) => P.strapi.documents(uid);
  const org = await d('api::organization.organization').create({ data: { name: 'E2E', slug: 'e2e' } });
  const site = await d('api::site.site').create({ data: { name: 'Next site', siteKey: 'next-site', organization: org.documentId, baseUrl: siteUrl } });
  ids.site = site.documentId;
  await d('api::destination.destination').create({
    data: { name: 'Next.js', site: site.documentId, connector: 'nextjs', enabled: true, secretRef: 'env:NEXT_E2E_SECRET', config: { revalidateUrl: `${siteUrl}/api/gcms/revalidate` } },
  });
  const keys = (await mgmt('POST', `/sites/${site.documentId}/rotate-keys`)).data;

  next = spawn(process.execPath, [path.join(root, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: path.join(root, 'examples/nextjs-site'),
    env: { ...process.env, NODE_ENV: 'production', CMS_URL: P.cmsUrl, CMS_DELIVERY_KEY: keys.deliveryKey, CMS_PREVIEW_KEY: keys.previewKey, GCMS_WEBHOOK_SECRET: SECRET, PREVIEW_SECRET: 'preview-secret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  next.stderr.on('data', (b) => process.stderr.write(`[next] ${b}`));
  await waitFor(async () => (await fetch(siteUrl).catch(() => null))?.ok, { timeout: 30000, label: 'next start' });
});

after(async () => {
  next?.kill();
  await P?.worker?.close();
  await P?.strapi?.destroy();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
});

test(`[${ENGINE}] Next.js site renders published content and the platform verifies it live`, async () => {
  const d = P.strapi.documents('api::page.page');
  const page = await d.create({ locale: 'en', data: { title: 'Physiotherapy', slug: 'physiotherapy', body: 'We treat **knees**.', site: ids.site, seo: { metaTitle: 'Physio | Clinic', metaDescription: 'Knee care' } } });
  ids.page = page.documentId;
  await d.publish({ documentId: page.documentId, locale: 'en' });
  const v1 = await waitFor(async () => { const p = await latest('page', page.documentId); return p?.state === 'verified_live' ? p : null; }, { timeout: 30000, label: 'v1 verified' });
  const html = await (await fetch(`${siteUrl}/physiotherapy`)).text();
  assert.match(html, /<strong>knees<\/strong>/);
  assert.match(html, /<title>Physio \| Clinic<\/title>/);
  assert.ok(html.includes(`content="${v1.revision}"`));
  assert.equal(v1.externalUrl, `${siteUrl}/physiotherapy`);

  // Update: ISR serves the old page until regeneration; the platform waits for the new revision.
  await d.update({ documentId: page.documentId, locale: 'en', data: { title: 'Physiotherapy & Rehab' } });
  await d.publish({ documentId: page.documentId, locale: 'en' });
  const v2 = await waitFor(async () => { const p = await latest('page', page.documentId); return p?.generation === 2 && p.state === 'verified_live' ? p : null; }, { timeout: 30000, label: 'v2 verified' });
  assert.notEqual(v2.revision, v1.revision);
  assert.match(await (await fetch(`${siteUrl}/physiotherapy`)).text(), /Physiotherapy &amp; Rehab/);
});

test(`[${ENGINE}] articles route to /blog/{slug}; preview shows drafts only in draft mode`, async () => {
  const d = P.strapi.documents('api::article.article');
  const a = await d.create({ locale: 'en', data: { title: 'Opening hours', slug: 'opening-hours', body: 'Open daily.', excerpt: 'Hours', site: ids.site, publishedDate: '2026-12-01T09:00:00.000Z' } });
  await d.publish({ documentId: a.documentId, locale: 'en' });
  await waitFor(async () => (await latest('article', a.documentId))?.state === 'verified_live', { timeout: 30000, label: 'article verified' });
  assert.match(await (await fetch(`${siteUrl}/blog`)).text(), /Opening hours/);

  const draft = await P.strapi.documents('api::page.page').create({ locale: 'en', data: { title: 'Coming soon', slug: 'coming-soon', body: 'draft', site: ids.site } });
  assert.equal((await fetch(`${siteUrl}/coming-soon`)).status, 404);
  const enable = await fetch(`${siteUrl}/api/preview?secret=preview-secret&path=/coming-soon`, { redirect: 'manual' });
  const cookie = enable.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'draft mode cookie set');
  const previewHtml = await (await fetch(`${siteUrl}/coming-soon`, { headers: { cookie } })).text();
  assert.match(previewHtml, /Coming soon/);
  assert.equal((await fetch(`${siteUrl}/api/preview?secret=wrong&path=/`)).status, 401);
  void draft;
});

test(`[${ENGINE}] withdrawal removes the page from the Next.js site`, async () => {
  await P.strapi.documents('api::page.page').unpublish({ documentId: ids.page, locale: 'en' });
  const w = await waitFor(async () => { const p = await latest('page', ids.page); return p?.operation === 'withdraw' && p.state === 'withdrawn' ? p : null; }, { timeout: 30000, label: 'withdrawn' });
  assert.equal(w.generation, 3);
  assert.equal((await fetch(`${siteUrl}/physiotherapy`)).status, 404);
});
