// Redis outage drill (architecture §8/§13): publication intents are durable in
// the CMS database, so a queue outage delays delivery but loses nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ENGINE, root, resetDatabase, flushRedis, startMockSite, startPlatform, startRedisProxy, waitFor } from './harness.mjs';

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require(path.join(root, 'packages/delivery-client/dist/webhook.js'));
const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/1';
const WORKER_TOKEN = 'test-worker-token-0123456789abcdef';
const SECRET = 'outage-site-secret';

let P, mock, proxy, adminToken, liveKey;
const ids = {};

async function mgmt(method, p) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${adminToken}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const latest = async () => (await mgmt('GET', `/content/page/${ids.page}/publications`)).body.data[0];

before(async () => {
  try {
    process.env.TEST_OUTAGE_SECRET = SECRET;
    await resetDatabase();
    await flushRedis(REDIS);
    proxy = await startRedisProxy(REDIS);
    mock = await startMockSite({ secret: SECRET, verifySignature: verifyWebhookSignature });
    P = await startPlatform({ redisUrl: proxy.url, workerToken: WORKER_TOKEN });
    adminToken = (await P.strapi.service('admin::api-token').create({ name: 'outage', type: 'full-access', lifespan: null, description: '' })).accessKey;
    const org = await P.strapi.documents('api::organization.organization').create({ data: { name: 'Org', slug: 'org' } });
    const site = await P.strapi.documents('api::site.site').create({ data: { name: 'Site', siteKey: 'site', organization: org.documentId, baseUrl: mock.url, defaultLocale: 'en' } });
    await P.strapi.documents('api::destination.destination').create({
      data: { name: 'Next', site: site.documentId, connector: 'nextjs', enabled: true, secretRef: 'env:TEST_OUTAGE_SECRET', config: { revalidateUrl: `${mock.url}/api/gcms/revalidate` } },
    });
    liveKey = (await mgmt('POST', `/sites/${site.documentId}/rotate-keys`)).body.data.deliveryKey;
    const page = await P.strapi.documents('api::page.page').create({ locale: 'en', data: { title: 'During outage', slug: 'during-outage', body: 'x', site: site.documentId } });
    ids.page = page.documentId;
  } catch (err) {
    console.error('SETUP FAILED', err);
    throw err;
  }
});

after(async () => {
  try {
    await P?.worker?.close();
    await P?.strapi?.destroy();
    mock?.server?.close();
    await proxy?.close();
  } finally {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  }
});

test(`[${ENGINE}] Redis outage: publishing is accepted, intent stays durable, delivery resumes on recovery`, async () => {
  proxy.cut();
  await new Promise((r) => setTimeout(r, 300));

  await P.strapi.documents('api::page.page').publish({ documentId: ids.page, locale: 'en' });

  // Readers are unaffected: the delivery API does not depend on Redis.
  const read = await fetch(`${P.cmsUrl}/api/delivery/v1/pages/during-outage`, { headers: { authorization: `Bearer ${liveKey}` } });
  assert.equal(read.status, 200);

  // The intent is recorded and stays queued while the queue is unreachable.
  await new Promise((r) => setTimeout(r, 1500));
  const pending = await latest();
  assert.ok(pending, 'publication intent recorded');
  assert.equal(pending.state, 'queued');
  assert.equal(mock.state.received.length, 0);

  // Health reports the problem.
  const health = await mgmt('GET', '/health');
  assert.equal(health.body.data.ok, false);
  assert.ok(health.body.data.queue.error, JSON.stringify(health.body.data.queue));

  proxy.restore();
  const done = await waitFor(async () => {
    const p = await latest();
    return p.state === 'verified_live' ? p : null;
  }, { label: 'verified after recovery', timeout: 30000 });
  assert.equal(done.generation, 1);
  assert.equal(mock.state.received.filter((b) => b.event === 'content.publish').length, 1, 'delivered exactly once');
  assert.equal((await mgmt('GET', '/health')).body.data.ok, true);
});
