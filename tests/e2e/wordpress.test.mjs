// End-to-end: publish into a real WordPress (connection mode B, delivery phase 3).
// Requires `docker compose --profile wordpress up -d` and scripts/wordpress-local-setup.sh,
// or WP_URL / WP_USER / WP_APP_PASSWORD pointing at a disposable test WordPress.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, resetDatabase, flushRedis, startPlatform, waitFor, ENGINE, uploadTestImage } from '../acceptance/harness.mjs';

const envFile = path.join(root, '.wordpress.local.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const { WP_URL, WP_USER, WP_APP_PASSWORD } = process.env;
const skip = !WP_URL || !WP_APP_PASSWORD ? 'WordPress test instance not configured' : false;

const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/3';
const WORKER_TOKEN = 'wp-e2e-worker-token-0123456789abcdef';
let P, adminToken;
const ids = {};
const auth = () => 'Basic ' + Buffer.from(`${WP_USER}:${WP_APP_PASSWORD.replace(/\s+/g, '')}`).toString('base64');
const wp = (p, init = {}) => fetch(`${WP_URL}/wp-json/wp/v2${p}`, { ...init, headers: { authorization: auth(), 'content-type': 'application/json', ...(init.headers ?? {}) } });
const mgmt = async (method, p) => (await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${adminToken}` } })).json();
const latest = async (id) => (await mgmt('GET', `/content/article/${id}/publications`)).data[0];

before(async () => {
  if (skip) return;
  process.env.WP_E2E_APP_PASSWORD = WP_APP_PASSWORD;
  await resetDatabase();
  await flushRedis(REDIS);
  P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
  adminToken = (await P.strapi.service('admin::api-token').create({ name: 'wp-e2e', type: 'full-access', lifespan: null, description: '' })).accessKey;
  const d = (uid) => P.strapi.documents(uid);
  const org = await d('api::organization.organization').create({ data: { name: 'WP Org', slug: 'wp-org' } });
  const site = await d('api::site.site').create({ data: { name: 'WP site', siteKey: 'wp-site', organization: org.documentId, baseUrl: WP_URL } });
  ids.site = site.documentId;
  const dest = await d('api::destination.destination').create({
    data: { name: 'WordPress', site: site.documentId, connector: 'wordpress', enabled: true, secretRef: 'env:WP_E2E_APP_PASSWORD', config: { baseUrl: WP_URL, username: WP_USER, conflictPolicy: 'fail' } },
  });
  ids.dest = dest.documentId;
});

after(async () => {
  await P?.worker?.close();
  await P?.strapi?.destroy();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
});

test(`[${ENGINE}] WordPress connection test reports the authenticated user`, { skip }, async () => {
  const r = await mgmt('POST', `/destinations/${ids.dest}/test`);
  assert.equal(r.data.ok, true, r.data.message);
});

test(`[${ENGINE}] publish, update, conflict detection and withdrawal against real WordPress`, { skip }, async () => {
  const d = P.strapi.documents('api::article.article');
  const slug = `gcms-e2e-${Date.now()}`;
  const a = await d.create({ locale: 'en', data: { title: 'Clinic “news” & updates', slug, body: 'First **version**.', excerpt: 'Short summary', site: ids.site, publishedDate: '2026-12-01T09:00:00.000Z' } });
  ids.article = a.documentId;
  await d.publish({ documentId: a.documentId, locale: 'en' });
  const v1 = await waitFor(async () => { const p = await latest(a.documentId); return p?.state === 'verified_live' ? p : p?.state === 'failed' ? p : null; }, { timeout: 30000, label: 'wp v1' });
  assert.equal(v1.state, 'verified_live', v1.lastError);
  const postId = v1.externalId;
  let post = await (await wp(`/posts/${postId}?context=edit`)).json();
  assert.equal(post.status, 'publish');
  assert.equal(post.slug, slug);
  assert.equal(post.title.raw, 'Clinic “news” & updates');
  assert.match(post.content.raw, /<strong>version<\/strong>/);
  assert.equal(post.date_gmt, '2026-12-01T09:00:00');

  // Update through the platform: same WordPress post, not a duplicate.
  await d.update({ documentId: a.documentId, locale: 'en', data: { body: 'Second version.' } });
  await d.publish({ documentId: a.documentId, locale: 'en' });
  const v2 = await waitFor(async () => { const p = await latest(a.documentId); return p?.generation === 2 && ['verified_live', 'failed'].includes(p.state) ? p : null; }, { timeout: 30000, label: 'wp v2' });
  assert.equal(v2.state, 'verified_live', v2.lastError);
  assert.equal(v2.externalId, postId);
  post = await (await wp(`/posts/${postId}?context=edit`)).json();
  assert.match(post.content.raw, /Second version/);
  const sameSlug = await (await wp(`/posts?slug=${slug}&status=publish,draft,trash`)).json();
  assert.equal(sameSlug.length, 1);

  // Someone edits the post directly in WordPress; WordPress stores modified_gmt at second precision.
  await new Promise((r) => setTimeout(r, 1100));
  await wp(`/posts/${postId}`, { method: 'POST', body: JSON.stringify({ title: 'Edited in WordPress' }) });
  await d.update({ documentId: a.documentId, locale: 'en', data: { body: 'Third version.' } });
  await d.publish({ documentId: a.documentId, locale: 'en' });
  const v3 = await waitFor(async () => { const p = await latest(a.documentId); return p?.generation === 3 && ['failed', 'verified_live'].includes(p.state) ? p : null; }, { timeout: 30000, label: 'wp conflict' });
  assert.equal(v3.state, 'failed');
  assert.match(v3.lastError, /edited at .* after the platform's last write/);
  post = await (await wp(`/posts/${postId}?context=edit`)).json();
  assert.equal(post.title.raw, 'Edited in WordPress', 'WordPress edit was not overwritten');

  // Withdrawal moves the post to the trash and is confirmed via the public API.
  await d.unpublish({ documentId: a.documentId, locale: 'en' });
  const w = await waitFor(async () => { const p = await latest(a.documentId); return p?.operation === 'withdraw' && ['withdrawn', 'failed'].includes(p.state) ? p : null; }, { timeout: 30000, label: 'wp withdrawn' });
  assert.equal(w.state, 'withdrawn', w.lastError);
  post = await (await wp(`/posts/${postId}?context=edit`)).json();
  assert.equal(post.status, 'trash');
  assert.ok([401, 403, 404, 410].includes((await fetch(`${WP_URL}/wp-json/wp/v2/posts/${postId}`)).status));
});

test(`[${ENGINE}] cover image is uploaded once to the WordPress media library and set as the featured image`, { skip }, async () => {
  const d = P.strapi.documents('api::article.article');
  const img = await uploadTestImage(P.strapi, { alt: 'Clinic entrance', color: [Date.now() % 255, 90, 160] });
  const slug = `gcms-media-${Date.now()}`;
  const a = await d.create({ locale: 'en', data: { title: 'With picture', slug, body: 'Hello', site: ids.site, coverImage: img.id } });
  await d.publish({ documentId: a.documentId, locale: 'en' });
  const v1 = await waitFor(async () => { const p = await latest(a.documentId); return ['verified_live', 'failed'].includes(p?.state) ? p : null; }, { timeout: 30000, label: 'wp media v1' });
  assert.equal(v1.state, 'verified_live', v1.lastError);
  const post = await (await wp(`/posts/${v1.externalId}?context=edit`)).json();
  assert.ok(post.featured_media > 0, 'featured image set');
  const media = await (await wp(`/media/${post.featured_media}?context=edit`)).json();
  assert.equal(media.alt_text, 'Clinic entrance');
  assert.equal(media.mime_type, 'image/png');

  // Republishing with the same image reuses the uploaded file.
  await d.update({ documentId: a.documentId, locale: 'en', data: { title: 'With picture v2' } });
  await d.publish({ documentId: a.documentId, locale: 'en' });
  const v2 = await waitFor(async () => { const p = await latest(a.documentId); return p?.generation === 2 && ['verified_live', 'failed'].includes(p.state) ? p : null; }, { timeout: 30000, label: 'wp media v2' });
  assert.equal(v2.state, 'verified_live', v2.lastError);
  const post2 = await (await wp(`/posts/${v1.externalId}?context=edit`)).json();
  assert.equal(post2.featured_media, post.featured_media);
  const copies = await (await wp(`/media?slug=${media.slug}&context=edit`)).json();
  assert.equal(copies.length, 1, 'no duplicate upload');
});
