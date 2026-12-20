// Product acceptance suite (architecture §14). Runs the same scenarios against
// whichever CMS database profile GCMS_DB selects: postgres | mysql.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ENGINE, root, resetDatabase, flushRedis, startMockSite, startPlatform, waitFor } from './harness.mjs';

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require(path.join(root, 'packages/delivery-client/dist/webhook.js'));
const { createClient } = require(path.join(root, 'packages/delivery-client/dist/index.js'));

const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/1';
const WORKER_TOKEN = 'test-worker-token-0123456789abcdef';
const SITE_SECRET = 'site-a-signing-secret';

let P; // platform
let mock;
let adminToken;
const ids = {};
const keys = {};

const PAGE = 'api::page.page';
const ARTICLE = 'api::article.article';

async function mgmt(method, p, body) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, {
    method,
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function delivery(p, key) {
  const res = await fetch(`${P.cmsUrl}/api/delivery/v1${p}`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

async function pubs(type, documentId) {
  const r = await mgmt('GET', `/content/${type}/${documentId}/publications`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}

const docs = (uid) => P.strapi.documents(uid);

async function createPage(site, slug, extra = {}, locale = 'en') {
  return docs(PAGE).create({ locale, data: { title: `Page ${slug}`, slug, body: `# ${slug}\n\nHello.`, site, seo: { metaTitle: `Meta ${slug}`, metaDescription: 'd', noIndex: false }, ...extra } });
}

before(async () => {
  try {
    await setup();
  } catch (err) {
    console.error('SETUP FAILED', err);
    throw err;
  }
});

async function setup() {
  process.env.TEST_SITE_A_SECRET = SITE_SECRET;
  await resetDatabase();
  await flushRedis(REDIS);
  mock = await startMockSite({ secret: SITE_SECRET, verifySignature: verifyWebhookSignature });
  P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
  const token = await P.strapi.service('admin::api-token').create({ name: 'acceptance', type: 'full-access', lifespan: null, description: '' });
  adminToken = token.accessKey;

  const org = await docs('api::organization.organization').create({ data: { name: 'Clinic Group', slug: 'clinic-group' } });
  const orgB = await docs('api::organization.organization').create({ data: { name: 'Other Co', slug: 'other-co' } });
  ids.orgA = org.documentId;
  const siteA = await docs('api::site.site').create({ data: { name: 'Clinic Site', siteKey: 'clinic-site', organization: org.documentId, baseUrl: mock.url, defaultLocale: 'en' } });
  const siteB = await docs('api::site.site').create({ data: { name: 'Other Site', siteKey: 'other-site', organization: orgB.documentId, baseUrl: 'https://other.example', defaultLocale: 'en' } });
  ids.siteA = siteA.documentId;
  ids.siteB = siteB.documentId;
  const dest = await docs('api::destination.destination').create({
    data: {
      name: 'Clinic Next.js',
      site: siteA.documentId,
      connector: 'nextjs',
      enabled: true,
      secretRef: 'env:TEST_SITE_A_SECRET',
      config: { revalidateUrl: `${mock.url}/api/gcms/revalidate`, routes: { 'api::article.article': '' } },
    },
  });
  ids.destA = dest.documentId;
  for (const [name, id] of [['A', ids.siteA], ['B', ids.siteB]]) {
    const r = await mgmt('POST', `/sites/${id}/rotate-keys`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    keys[name] = r.body.data;
  }
}

after(async () => {
  await P?.worker?.close();
  await P?.strapi?.destroy();
  mock?.server?.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
});

test(`[${ENGINE}] EXT-01/02 create, publish and retrieve a representative page`, async () => {
  const page = await createPage(ids.siteA, 'services');
  ids.page = page.documentId;
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const r = await delivery('/pages/services', keys.A.deliveryKey);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.title, 'Page services');
  assert.equal(r.body.data.seo.metaTitle, 'Meta services');
  assert.match(r.body.data.revision, /^[0-9a-f]{32}$/);
  assert.equal(r.headers.get('etag'), `"${r.body.data.revision}"`);
  const list = await delivery('/pages', keys.A.deliveryKey);
  assert.equal(list.body.meta.total, 1);

  // The SDK reads the same contract.
  const client = createClient({ baseUrl: P.cmsUrl, deliveryKey: keys.A.deliveryKey });
  const viaSdk = await client.getPage('services');
  assert.equal(viaSdk.revision, r.body.data.revision);
});

test(`[${ENGINE}] EXT-10 accepted delivery is distinguished from verified visibility`, async () => {
  const states = new Set();
  const final = await waitFor(async () => {
    const [p] = await pubs('page', ids.page);
    if (p) states.add(p.state);
    return p && p.state === 'verified_live' ? p : null;
  }, { label: 'verified_live' });
  assert.equal(final.externalUrl, `${mock.url}/services`);
  assert.equal(mock.state.pages.get('/services').revision, final.revision);

  // Now make the site serve stale content for a few reads after the next update.
  mock.state.staleReads = 3;
  await docs(PAGE).update({ documentId: ids.page, locale: 'en', data: { title: 'Services v2' } });
  await docs(PAGE).publish({ documentId: ids.page, locale: 'en' });
  const seen = new Set();
  const v2 = await waitFor(async () => {
    const [p] = await pubs('page', ids.page);
    if (p) seen.add(p.state);
    return p && p.generation === 2 && p.state === 'verified_live' ? p : null;
  }, { label: 'v2 verified', interval: 50 });
  assert.ok(seen.has('awaiting_visibility'), `expected an awaiting_visibility state before verification, saw ${[...seen]}`);
  assert.equal(mock.state.pages.get('/services').title, 'Services v2');
  assert.notEqual(v2.revision, final.revision);
});

test(`[${ENGINE}] EXT-07 repeating a publication request does not duplicate delivery`, async () => {
  const before = mock.state.received.length;
  await docs(PAGE).publish({ documentId: ids.page, locale: 'en' });
  await docs(PAGE).publish({ documentId: ids.page, locale: 'en' });
  await mgmt('POST', `/content/page/${ids.page}/sync`);
  await new Promise((r) => setTimeout(r, 1200));
  const [p] = await pubs('page', ids.page);
  assert.equal(p.generation, 2, 'no new generation for an unchanged revision');
  assert.equal(mock.state.received.length, before, 'no additional webhook');
});

test(`[${ENGINE}] EXT-06 draft isolation`, async () => {
  const draft = await createPage(ids.siteA, 'secret-draft', { title: 'Unapproved' });
  assert.equal((await delivery('/pages/secret-draft', keys.A.deliveryKey)).status, 404);
  const list = await delivery('/pages', keys.A.deliveryKey);
  assert.ok(!list.body.data.some((d) => d.slug === 'secret-draft'));
  assert.equal((await pubs('page', draft.documentId)).length, 0, 'no publication for an unapproved draft');

  // Preview key sees drafts; delivery key cannot use preview; preview key cannot use delivery.
  const prev = await delivery('/preview/pages/secret-draft', keys.A.previewKey);
  assert.equal(prev.status, 200);
  assert.equal(prev.headers.get('cache-control'), 'private, no-store');
  assert.equal((await delivery('/preview/pages/secret-draft', keys.A.deliveryKey)).status, 401);
  assert.equal((await delivery('/pages/services', keys.A.previewKey)).status, 401);

  // Editing the draft of a published page does not leak through delivery.
  await docs(PAGE).update({ documentId: ids.page, locale: 'en', data: { title: 'Unapproved edit' } });
  const live = await delivery('/pages/services', keys.A.deliveryKey);
  assert.equal(live.body.data.title, 'Services v2');
  assert.equal(mock.state.pages.get('/services').title, 'Services v2');
  // restore draft to the published title for later scenarios
  await docs(PAGE).discardDraft({ documentId: ids.page, locale: 'en' });
});

test(`[${ENGINE}] EXT-05 a key for site B cannot read site A content`, async () => {
  const other = await createPage(ids.siteB, 'services', { title: 'Other services' });
  await docs(PAGE).publish({ documentId: other.documentId, locale: 'en' });
  const a = await delivery('/pages/services', keys.A.deliveryKey);
  const b = await delivery('/pages/services', keys.B.deliveryKey);
  assert.equal(a.body.data.title, 'Services v2');
  assert.equal(b.body.data.title, 'Other services');
  assert.equal((await delivery('/preview/pages/secret-draft', keys.B.previewKey)).status, 404);
  assert.equal((await delivery('/pages', undefined)).status, 401);
  // Forged key with site A's prefix and site B's secret part.
  const forged = `gcms_live_clinic-site.${keys.B.deliveryKey.split('.').pop()}`;
  assert.equal((await delivery('/pages', forged)).status, 401);
  // Site B has no destinations: nothing is queued for it.
  assert.equal((await pubs('page', other.documentId)).length, 0);
  // Internal worker API rejects callers without the worker token.
  const res = await fetch(`${P.cmsUrl}/api/internal/publishing/tick`, { method: 'POST' });
  assert.equal(res.status, 403);
  // Management API rejects site keys.
  const m = await fetch(`${P.cmsUrl}/api/platform/sites/${ids.siteA}/rotate-keys`, { method: 'POST', headers: { authorization: `Bearer ${keys.A.deliveryKey}` } });
  assert.equal(m.status, 401);
});

test(`[${ENGINE}] EXT-19 unsupported destination operation is explained, not faked`, async () => {
  const art = await docs(ARTICLE).create({ locale: 'en', data: { title: 'News', slug: 'news', body: 'x', site: ids.siteA, publishedDate: '2026-12-01T10:00:00.000Z' } });
  await docs(ARTICLE).publish({ documentId: art.documentId, locale: 'en' });
  const [p] = await waitFor(async () => {
    const l = await pubs('article', art.documentId);
    return l.length ? l : null;
  });
  assert.equal(p.state, 'failed');
  assert.equal(p.errorKind, 'unsupported');
  assert.match(p.lastError, /does not support api::article\.article/);
  assert.ok(!mock.state.received.some((x) => x.content.id === art.documentId));
  // The delivery API still serves it (headless reads are not a destination push).
  assert.equal((await delivery('/articles/news', keys.A.deliveryKey)).status, 200);
});

test(`[${ENGINE}] EXT-09 destination outage: bounded retries, visible failure, never verified`, async () => {
  mock.state.failAll = true;
  const page = await createPage(ids.siteA, 'outage');
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const seen = new Set();
  const p = await waitFor(async () => {
    const [x] = await pubs('page', page.documentId);
    if (x) seen.add(x.state);
    return x && x.state === 'failed' ? x : null;
  }, { label: 'failed after retries', timeout: 30000 });
  mock.state.failAll = false;
  assert.equal(p.attempts, 3);
  assert.match(p.lastError, /HTTP 503/);
  assert.ok(!seen.has('verified_live'));
  assert.ok(seen.has('uncertain') || seen.has('queued'));

  // Editor retry creates a new generation that succeeds once the site recovers.
  const r = await mgmt('POST', `/publications/${p.publicationId}/retry`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ok = await waitFor(async () => {
    const [x] = await pubs('page', page.documentId);
    return x.state === 'verified_live' ? x : null;
  }, { label: 'retry verified' });
  assert.equal(ok.generation, 2);
});

test(`[${ENGINE}] EXT-08 worker crash mid-operation: intent survives and is reconciled`, async () => {
  const page = await createPage(ids.siteA, 'crash');
  // Stop the real worker so we can impersonate one that dies after claiming.
  await P.worker.close();
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const [queued] = await pubs('page', page.documentId);
  const claim = await fetch(`${P.cmsUrl}/api/internal/publishing/publications/${queued.publicationId}/claim`, {
    method: 'POST',
    headers: { 'x-gcms-worker-token': WORKER_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'deliver' }),
  }).then((r) => r.json());
  assert.equal(claim.action, 'run', JSON.stringify(claim));
  // ... the "worker" dies here without reporting. Lease expires -> uncertain.
  await waitFor(async () => (await pubs('page', page.documentId))[0].state === 'uncertain', { label: 'uncertain' });
  // A stale report with the dead worker's lease must be ignored after re-claim.
  P.worker = P.newWorker();
  const done = await waitFor(async () => {
    const [x] = await pubs('page', page.documentId);
    return x.state === 'verified_live' ? x : null;
  }, { label: 'recovered' });
  assert.equal(done.attempts, 2);
  const stale = await fetch(`${P.cmsUrl}/api/internal/publishing/publications/${queued.publicationId}/report`, {
    method: 'POST',
    headers: { 'x-gcms-worker-token': WORKER_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'deliver', leaseToken: claim.leaseToken, result: { outcome: 'failed', errorKind: 'permanent', error: 'late' } }),
  }).then((r) => r.json());
  assert.equal(stale.ignored, true);
  assert.equal((await pubs('page', page.documentId))[0].state, 'verified_live');
  assert.equal(mock.state.received.filter((x) => x.content.id === page.documentId).length, 1);
});

test(`[${ENGINE}] EXT-11 withdraw content`, async () => {
  await docs(PAGE).unpublish({ documentId: ids.page, locale: 'en' });
  assert.equal((await delivery('/pages/services', keys.A.deliveryKey)).status, 404);
  const p = await waitFor(async () => {
    const [x] = await pubs('page', ids.page);
    return x.operation === 'withdraw' && x.state === 'withdrawn' ? x : null;
  }, { label: 'withdrawn' });
  assert.equal(p.generation, 3);
  assert.equal(mock.state.pages.has('/services'), false);
});

test(`[${ENGINE}] EXT-21 replaying an obsolete publication neither restores withdrawn content nor overwrites newer revisions`, async () => {
  const page = await createPage(ids.siteA, 'replay', { title: 'A' });
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const genA = await waitFor(async () => (await pubs('page', page.documentId)).find((x) => x.generation === 1));
  await docs(PAGE).update({ documentId: page.documentId, locale: 'en', data: { title: 'B' } });
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  await docs(PAGE).unpublish({ documentId: page.documentId, locale: 'en' });
  await waitFor(async () => {
    const [x] = await pubs('page', page.documentId);
    return x.generation === 3 && x.state === 'withdrawn';
  }, { label: 'withdrawn after A,B' });
  // Replay the delayed job for A, exactly as the worker would.
  const { processJob, CmsClient } = require(path.join(root, 'apps/worker/dist/index.js'));
  const outcome = await processJob('deliver', { publicationId: genA.publicationId }, { cms: new CmsClient(P.cmsUrl, WORKER_TOKEN), workerId: 'replay' });
  assert.equal(outcome, 'skip');
  assert.equal(mock.state.pages.has('/replay'), false, 'withdrawn content was not restored');
});

test(`[${ENGINE}] EXT-20 multilingual portability (Unicode, locales, slugs, timestamps)`, async () => {
  const art = await docs(ARTICLE).create({
    locale: 'en',
    data: { title: 'Knee care', slug: 'Knee-Care', body: 'en', site: ids.siteA, publishedDate: '2026-03-29T01:30:00.000Z' },
  });
  assert.equal(art.slug, 'knee-care', 'slug normalized');
  await docs(ARTICLE).update({
    documentId: art.documentId,
    locale: 'hi',
    data: { title: 'घुटने की देखभाल — “उद्धरण” 😀', slug: 'knee-care', body: 'हिन्दी सामग्री', site: ids.siteA, publishedDate: '2026-03-29T01:30:00.000Z' },
  });
  await docs(ARTICLE).publish({ documentId: art.documentId, locale: 'en' });
  await docs(ARTICLE).publish({ documentId: art.documentId, locale: 'hi' });
  const en = await delivery('/articles/knee-care?locale=en', keys.A.deliveryKey);
  const hi = await delivery('/articles/knee-care?locale=hi', keys.A.deliveryKey);
  assert.equal(en.body.data.locale, 'en');
  assert.equal(hi.body.data.title, 'घुटने की देखभाल — “उद्धरण” 😀');
  assert.equal(hi.body.data.body, 'हिन्दी सामग्री');
  assert.equal(hi.body.data.publishedDate, '2026-03-29T01:30:00.000Z');
  assert.equal(en.body.data.id, hi.body.data.id, 'same document across locales');
  assert.equal((await delivery('/articles/knee-care?locale=xx', keys.A.deliveryKey)).status, 400);
  // Duplicate slug on the same site and locale is rejected.
  await assert.rejects(() => docs(ARTICLE).create({ locale: 'en', data: { title: 'Dup', slug: 'knee-care', site: ids.siteA } }), /already used/);
  // ...but allowed on another site.
  await docs(ARTICLE).create({ locale: 'en', data: { title: 'Other', slug: 'knee-care', site: ids.siteB } });
});

test(`[${ENGINE}] EXT-16 revoked secrets fail closed without exposing credentials`, async () => {
  const old = keys.A.deliveryKey;
  const r = await mgmt('POST', `/sites/${ids.siteA}/rotate-keys`);
  keys.A = r.body.data;
  assert.equal((await delivery('/pages', old)).status, 401);
  assert.equal((await delivery('/pages', keys.A.deliveryKey)).status, 200);

  delete process.env.TEST_SITE_A_SECRET;
  const page = await createPage(ids.siteA, 'no-secret');
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const p = await waitFor(async () => {
    const [x] = await pubs('page', page.documentId);
    return x && x.state === 'failed' ? x : null;
  }, { label: 'failed without secret' });
  assert.equal(p.errorKind, 'permanent');
  assert.ok(!String(p.lastError).includes(SITE_SECRET));
  const t = await mgmt('POST', `/destinations/${ids.destA}/test`);
  assert.equal(t.body.data.ok, false);
  process.env.TEST_SITE_A_SECRET = SITE_SECRET;
});

test(`[${ENGINE}] connector capabilities are advertised`, async () => {
  const r = await mgmt('GET', `/destinations/${ids.destA}/capabilities`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.capabilities.contentTypes, ['api::page.page']);
  assert.deepEqual(r.body.data.configProblems, []);
});

test(`[${ENGINE}] EXT-05 admin editors only see and edit content of their own organizations`, async () => {
  const roleSvc = P.strapi.service('admin::role');
  const role = await roleSvc.create({ name: 'Organization editor', description: 'Scoped to own organizations' });
  const fields = ['title', 'slug', 'site', 'body', 'seo.metaTitle', 'seo.metaDescription', 'seo.canonicalUrl', 'seo.noIndex'];
  await roleSvc.assignPermissions(
    role.id,
    ['read', 'update'].map((a) => ({ action: `plugin::content-manager.explorer.${a}`, subject: PAGE, properties: { fields, locales: ['en', 'hi'] }, conditions: ['api::gcms-org-content'] })),
  );
  const password = `Ed1tor-${Math.random().toString(36).slice(2)}A`;
  const user = await P.strapi.service('admin::user').create({ firstname: 'Org', lastname: 'Editor', email: 'org-editor@example.test', password, isActive: true, roles: [role.id] });
  await docs('api::organization.organization').update({ documentId: ids.orgA, data: { editors: [user.id] } });

  const login = await fetch(`${P.cmsUrl}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'org-editor@example.test', password }) }).then((r) => r.json());
  const token = login.data?.token;
  assert.ok(token, JSON.stringify(login));
  const cm = (p, init = {}) => fetch(`${P.cmsUrl}/content-manager/collection-types/${PAGE}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });

  const list = await (await cm('?page=1&pageSize=100&locale=en')).json();
  const titles = list.results.map((r) => r.title);
  assert.ok(titles.length > 0, 'editor sees own organization content');
  assert.ok(!titles.includes('Other services'), `site B content leaked: ${titles}`);

  const otherPage = await docs(PAGE).findFirst({ locale: 'en', filters: { site: { documentId: ids.siteB } } });
  const read = await cm(`/${otherPage.documentId}?locale=en`);
  assert.ok([403, 404].includes(read.status), `read other org: HTTP ${read.status}`);
  const write = await cm(`/${otherPage.documentId}?locale=en`, { method: 'PUT', body: JSON.stringify({ title: 'hijacked' }) });
  assert.ok([403, 404].includes(write.status), `write other org: HTTP ${write.status}`);
  const after = await docs(PAGE).findOne({ documentId: otherPage.documentId, locale: 'en' });
  assert.equal(after.title, 'Other services');
});

test(`[${ENGINE}] operational diagnostics report queue and publication health`, async () => {
  const r = await mgmt('GET', '/health');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.database, ENGINE === 'postgres' ? 'postgres' : 'mysql');
  assert.equal(typeof r.body.data.queue.waiting, 'number');
  assert.ok(r.body.data.publications.verified_live >= 1);
  assert.ok(r.body.data.needsAction >= 1, 'failed publications are counted as needing action');
  assert.ok([401, 403].includes((await fetch(`${P.cmsUrl}/api/platform/health`)).status));
});

test(`[${ENGINE}] Prometheus metrics: token-protected, state gauges and request counters`, async () => {
  delete process.env.GCMS_METRICS_TOKEN;
  assert.equal((await fetch(`${P.cmsUrl}/metrics`)).status, 404, 'disabled unless a token is configured');
  process.env.GCMS_METRICS_TOKEN = 'metrics-token-for-tests';
  assert.equal((await fetch(`${P.cmsUrl}/metrics`)).status, 401);
  assert.equal((await fetch(`${P.cmsUrl}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const res = await fetch(`${P.cmsUrl}/metrics`, { headers: { authorization: 'Bearer metrics-token-for-tests' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const text = await res.text();
  const value = (re) => Number(text.match(re)?.[1]);
  assert.ok(value(/^gcms_publications\{state="verified_live"\} (\d+)$/m) >= 1, text);
  assert.ok(value(/^gcms_publications_needs_action (\d+)$/m) >= 1);
  assert.equal(value(/^gcms_queue_up (\d)$/m), 1);
  assert.match(text, /^gcms_publications\{state="withdrawn"\} \d+$/m);
  assert.ok(value(/^gcms_http_requests_total\{group="delivery",status="2xx"\} (\d+)$/m) >= 1);
  assert.ok(value(/^gcms_http_requests_total\{group="delivery",status="4xx"\} (\d+)$/m) >= 1);
  assert.match(text, /^gcms_http_request_duration_seconds_count\{group="platform"\} \d+$/m);
  delete process.env.GCMS_METRICS_TOKEN;

  // Worker side: counters for the jobs this worker ran.
  const w = P.workerMetrics.render();
  assert.match(w, /^gcms_worker_jobs_total\{job="deliver",outcome="[a-z_]+"\} \d+$/m);
  assert.match(w, /^gcms_worker_job_duration_seconds_count\{job="deliver"\} \d+$/m);
});
