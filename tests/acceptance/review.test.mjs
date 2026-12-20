// Review workflow (multi-step approval) and rollback.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ENGINE, root, resetDatabase, flushRedis, startMockSite, startPlatform, waitFor, uploadTestImage } from './harness.mjs';

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require(path.join(root, 'packages/delivery-client/dist/webhook.js'));
const REDIS = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/1';
const WORKER_TOKEN = 'test-worker-token-0123456789abcdef';
const SECRET = 'review-site-secret';
const PAGE = 'api::page.page';

let P, mock, adminToken;
const ids = {};
const keys = {};
const users = {};

const docs = (uid) => P.strapi.documents(uid);
async function mgmt(method, p, body) {
  const res = await fetch(`${P.cmsUrl}/api/platform${p}`, { method, headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function delivery(p, key) {
  const res = await fetch(`${P.cmsUrl}/api/delivery/v1${p}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function as(user, method, p, body) {
  const res = await fetch(`${P.cmsUrl}${p}`, { method, headers: { authorization: `Bearer ${users[user].token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function makeUser(name, roleId) {
  const password = `Pw-${Math.random().toString(36).slice(2)}A1`;
  const email = `${name}@example.test`;
  const u = await P.strapi.service('admin::user').create({ firstname: name, lastname: 'User', email, password, isActive: true, roles: [roleId] });
  const login = await fetch(`${P.cmsUrl}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  assert.ok(login.data?.token, JSON.stringify(login));
  users[name] = { id: u.id, token: login.data.token };
  return u;
}

before(async () => {
  try {
    process.env.TEST_REVIEW_SECRET = SECRET;
    await resetDatabase();
    await flushRedis(REDIS);
    mock = await startMockSite({ secret: SECRET, verifySignature: verifyWebhookSignature });
    P = await startPlatform({ redisUrl: REDIS, workerToken: WORKER_TOKEN });
    adminToken = (await P.strapi.service('admin::api-token').create({ name: 'review', type: 'full-access', lifespan: null, description: '' })).accessKey;
    const org = await docs('api::organization.organization').create({ data: { name: 'Org', slug: 'org' } });
    ids.org = org.documentId;
    const open = await docs('api::site.site').create({ data: { name: 'Open site', siteKey: 'open', organization: org.documentId, baseUrl: mock.url, defaultLocale: 'en' } });
    const strict = await docs('api::site.site').create({ data: { name: 'Regulated site', siteKey: 'regulated', organization: org.documentId, baseUrl: 'https://regulated.example', defaultLocale: 'en', requireApproval: true, approvalsRequired: 2 } });
    ids.open = open.documentId;
    ids.strict = strict.documentId;
    await docs('api::destination.destination').create({
      data: { name: 'Open Next', site: open.documentId, connector: 'nextjs', enabled: true, secretRef: 'env:TEST_REVIEW_SECRET', config: { revalidateUrl: `${mock.url}/api/gcms/revalidate` } },
    });
    for (const [k, id] of [['open', ids.open], ['strict', ids.strict]]) keys[k] = (await mgmt('POST', `/sites/${id}/rotate-keys`)).body.data.deliveryKey;

    // Roles: editors can edit and publish their organization's pages; approvers can additionally approve.
    const roleSvc = P.strapi.service('admin::role');
    const fields = ['title', 'slug', 'site', 'body', 'seo.metaTitle', 'seo.metaDescription', 'seo.canonicalUrl', 'seo.noIndex'];
    const cmPerms = ['read', 'create', 'update', 'publish'].map((a) => ({
      action: `plugin::content-manager.explorer.${a}`,
      subject: PAGE,
      properties: a === 'publish' ? { locales: ['en', 'hi'] } : { fields, locales: ['en', 'hi'] },
      conditions: ['api::gcms-org-content'],
    }));
    const editor = await roleSvc.create({ name: 'Editor (review test)', description: 'x' });
    await roleSvc.assignPermissions(editor.id, cmPerms);
    const approver = await roleSvc.create({ name: 'Approver (review test)', description: 'x' });
    await roleSvc.assignPermissions(approver.id, [...cmPerms, { action: 'api::gcms-approve', subject: null, properties: {}, conditions: [] }]);
    await makeUser('writer', editor.id);
    await makeUser('reviewer1', approver.id);
    await makeUser('reviewer2', approver.id);
    await docs('api::organization.organization').update({ documentId: ids.org, data: { editors: [users.writer.id, users.reviewer1.id, users.reviewer2.id] } });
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
  } finally {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  }
});

const latestPub = async (id) => (await mgmt('GET', `/content/page/${id}/publications`)).body.data[0];

test(`[${ENGINE}] rollback restores an earlier revision and delivers it as a new generation`, async () => {
  const page = await docs(PAGE).create({ locale: 'en', data: { title: 'Prices v1', slug: 'prices', body: 'Old prices', site: ids.open } });
  ids.page = page.documentId;
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const v1 = await waitFor(async () => {
    const p = await latestPub(page.documentId);
    return p?.state === 'verified_live' ? p : null;
  }, { label: 'v1 live' });
  await docs(PAGE).update({ documentId: page.documentId, locale: 'en', data: { title: 'Prices v2 (wrong)', body: 'Mistake' } });
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  await waitFor(async () => {
    const p = await latestPub(page.documentId);
    return p?.generation === 2 && p.state === 'verified_live' ? p : null;
  }, { label: 'v2 live' });

  const revs = (await mgmt('GET', `/content/page/${page.documentId}/revisions?locale=en`)).body.data;
  assert.equal(revs.length, 2);
  assert.equal(revs[0].current, true);
  assert.equal(revs[1].revision, v1.revision);

  const rb = await mgmt('POST', `/content/page/${page.documentId}/rollback`, { locale: 'en', revision: v1.revision });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  assert.equal(rb.body.data.revision, v1.revision);
  const live = await delivery('/pages/prices', keys.open);
  assert.equal(live.body.data.title, 'Prices v1');
  assert.equal(live.body.data.revision, v1.revision);
  const g3 = await waitFor(async () => {
    const p = await latestPub(page.documentId);
    return p?.generation === 3 && p.state === 'verified_live' ? p : null;
  }, { label: 'rollback delivered as generation 3' });
  assert.equal(g3.revision, v1.revision);
  assert.equal(mock.state.pages.get('/prices').title, 'Prices v1');
  const after = (await mgmt('GET', `/content/page/${page.documentId}/revisions?locale=en`)).body.data;
  assert.ok(after.find((r) => r.revision === v1.revision).current);

  assert.equal((await mgmt('POST', `/content/page/${page.documentId}/rollback`, { locale: 'en', revision: 'deadbeef' })).status, 404);
});

test(`[${ENGINE}] regulated site: publishing needs two approvals from people other than the author`, async () => {
  const created = await as('writer', 'POST', `/content-manager/collection-types/${PAGE}?locale=en`, { title: 'Dosage guide', slug: 'dosage', body: 'Take 1 tablet.', site: ids.strict });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data.documentId;
  ids.regulated = id;
  const publish = () => as('writer', 'POST', `/content-manager/collection-types/${PAGE}/${id}/actions/publish?locale=en`, {});

  // No review yet: the real admin publish action is refused with an explanation.
  let r = await publish();
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error.message, /requires 2 approval/);

  const req = await as('writer', 'POST', `/gcms/content/page/${id}/request-review`, { locale: 'en', note: 'Please check dosage' });
  assert.equal(req.status, 200, JSON.stringify(req.body));
  const approvalId = req.body.data.documentId;

  // The author has no approve permission; approvers cannot approve their own request either.
  assert.equal((await as('writer', 'POST', `/gcms/approvals/${approvalId}/decide`, { decision: 'approve' })).status, 403);

  r = await as('reviewer1', 'POST', `/gcms/approvals/${approvalId}/decide`, { decision: 'approve', comment: 'ok' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.state, 'pending', 'one of two approvals');
  assert.equal((await as('reviewer1', 'POST', `/gcms/approvals/${approvalId}/decide`, { decision: 'approve' })).status, 409, 'same person cannot approve twice');
  assert.equal((await publish()).status, 400);

  r = await as('reviewer2', 'POST', `/gcms/approvals/${approvalId}/decide`, { decision: 'approve' });
  assert.equal(r.body.data.state, 'approved');

  // Editing after approval invalidates it: the approved text is not what would be published.
  await as('writer', 'PUT', `/content-manager/collection-types/${PAGE}/${id}?locale=en`, { title: 'Dosage guide', slug: 'dosage', body: 'Take 10 tablets.', site: ids.strict });
  r = await publish();
  assert.equal(r.status, 400, 'edited draft needs a new review');

  // Restore the approved text: the approval for that exact revision applies again.
  await as('writer', 'PUT', `/content-manager/collection-types/${PAGE}/${id}?locale=en`, { title: 'Dosage guide', slug: 'dosage', body: 'Take 1 tablet.', site: ids.strict });
  r = await publish();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await delivery('/pages/dosage', keys.strict)).body.data.body, 'Take 1 tablet.');

  const status = await as('reviewer1', 'GET', `/gcms/content/page/${id}?locale=en`);
  assert.equal(status.status, 200);
  assert.equal(status.body.data.requireApproval, true);
  assert.equal(status.body.data.canApprove, true);
  assert.equal(status.body.data.approvals[0].state, 'used');
  assert.equal(status.body.data.revisions.length, 1);
});

test(`[${ENGINE}] a rejected review blocks publishing; a stale review cannot be approved`, async () => {
  const id = ids.regulated;
  await as('writer', 'PUT', `/content-manager/collection-types/${PAGE}/${id}?locale=en`, { title: 'Dosage guide', slug: 'dosage', body: 'Take 2 tablets.', site: ids.strict });
  const req = await as('writer', 'POST', `/gcms/content/page/${id}/request-review`, { locale: 'en' });
  const rej = await as('reviewer1', 'POST', `/gcms/approvals/${req.body.data.documentId}/decide`, { decision: 'reject', comment: 'needs a source' });
  assert.equal(rej.body.data.state, 'rejected');
  assert.equal((await as('writer', 'POST', `/content-manager/collection-types/${PAGE}/${id}/actions/publish?locale=en`, {})).status, 400);

  const req2 = await as('writer', 'POST', `/gcms/content/page/${id}/request-review`, { locale: 'en' });
  await as('writer', 'PUT', `/content-manager/collection-types/${PAGE}/${id}?locale=en`, { title: 'Dosage guide', slug: 'dosage', body: 'Take 3 tablets.', site: ids.strict });
  const stale = await as('reviewer1', 'POST', `/gcms/approvals/${req2.body.data.documentId}/decide`, { decision: 'approve' });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error.message, /draft changed/);
  assert.equal((await delivery('/pages/dosage', keys.strict)).body.data.body, 'Take 1 tablet.', 'live content unchanged');
});

test(`[${ENGINE}] rollback to a previously approved revision needs no new approval`, async () => {
  const revs = (await mgmt('GET', `/content/page/${ids.regulated}/revisions?locale=en`)).body.data;
  const r = await as('writer', 'POST', `/gcms/content/page/${ids.regulated}/rollback`, { locale: 'en', revision: revs[0].revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await delivery('/pages/dosage', keys.strict)).body.data.body, 'Take 1 tablet.');
});

test(`[${ENGINE}] admin publishing API is scoped to the user's organizations`, async () => {
  const otherOrg = await docs('api::organization.organization').create({ data: { name: 'Other', slug: 'other' } });
  const site = await docs('api::site.site').create({ data: { name: 'Other', siteKey: 'other', organization: otherOrg.documentId, baseUrl: 'https://o.example', defaultLocale: 'en' } });
  const p = await docs(PAGE).create({ locale: 'en', data: { title: 'Private', slug: 'private', body: 'x', site: site.documentId } });
  assert.equal((await as('writer', 'GET', `/gcms/content/page/${p.documentId}?locale=en`)).status, 403);
  assert.equal((await as('writer', 'POST', `/gcms/content/page/${p.documentId}/request-review`, { locale: 'en' })).status, 403);
  assert.ok([401, 403].includes((await fetch(`${P.cmsUrl}/gcms/content/page/${p.documentId}`)).status));
});

test(`[${ENGINE}] cover images are part of the contract and the revision, and survive rollback`, async () => {
  const img1 = await uploadTestImage(P.strapi, { alt: 'Reception desk', color: [200, 30, 30] });
  const img2 = await uploadTestImage(P.strapi, { alt: 'Waiting room', color: [30, 200, 30] });
  const page = await docs(PAGE).create({ locale: 'en', data: { title: 'Visit us', slug: 'visit', body: 'x', site: ids.open, coverImage: img1.id } });
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const r1 = (await delivery('/pages/visit', keys.open)).body.data;
  assert.equal(r1.coverImage.alternativeText, 'Reception desk');
  assert.equal(r1.coverImage.hash, img1.hash);
  assert.match(r1.coverImage.url, /^http:\/\/127\.0\.0\.1:\d+\/uploads\//);
  const bytes = await fetch(r1.coverImage.url);
  assert.equal(bytes.status, 200, 'image URL in the contract is fetchable');
  assert.equal(bytes.headers.get('content-type'), 'image/png');

  await docs(PAGE).update({ documentId: page.documentId, locale: 'en', data: { coverImage: img2.id } });
  await docs(PAGE).publish({ documentId: page.documentId, locale: 'en' });
  const r2 = (await delivery('/pages/visit', keys.open)).body.data;
  assert.notEqual(r2.revision, r1.revision, 'changing only the image changes the revision');
  assert.equal(r2.coverImage.hash, img2.hash);

  const rb = await mgmt('POST', `/content/page/${page.documentId}/rollback`, { locale: 'en', revision: r1.revision });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  const r3 = (await delivery('/pages/visit', keys.open)).body.data;
  assert.equal(r3.coverImage.hash, img1.hash);
  assert.equal(r3.revision, r1.revision);
});
