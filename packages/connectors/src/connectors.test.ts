import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { signPayload, verifySignature } from './signing';
import { assertAllowedUrl } from './http';
import { wordpressConnector, marker } from './wordpress';
import { nextjsConnector } from './nextjs';
import type { DeliveryContext } from './contract';

test('webhook signatures verify and reject tampering / stale timestamps', () => {
  const sig = signPayload('s3cret', '{"a":1}');
  assert.equal(verifySignature('s3cret', '{"a":1}', sig), true);
  assert.equal(verifySignature('s3cret', '{"a":2}', sig), false);
  assert.equal(verifySignature('other', '{"a":1}', sig), false);
  const old = signPayload('s3cret', 'x', Math.floor(Date.now() / 1000) - 3600);
  assert.equal(verifySignature('s3cret', 'x', old), false);
});

test('destination URLs: private and non-https targets are refused by default', () => {
  const prev = process.env.GCMS_ALLOW_PRIVATE_DESTINATIONS;
  delete process.env.GCMS_ALLOW_PRIVATE_DESTINATIONS;
  for (const u of ['http://127.0.0.1/x', 'https://localhost/x', 'https://10.0.0.5/', 'https://169.254.169.254/latest', 'http://example.com', 'file:///etc/passwd', 'https://db.internal/']) {
    assert.throws(() => assertAllowedUrl(u), Error, u);
  }
  assert.doesNotThrow(() => assertAllowedUrl('https://example.com/api'));
  if (prev !== undefined) process.env.GCMS_ALLOW_PRIVATE_DESTINATIONS = prev;
});

test('nextjs capabilities reflect route mapping', () => {
  assert.deepEqual(nextjsConnector.capabilities({}).contentTypes, ['api::page.page', 'api::article.article']);
  assert.deepEqual(nextjsConnector.capabilities({ routes: { 'api::page.page': '' } }).contentTypes, ['api::article.article']);
});

/** Minimal in-memory WordPress REST API. */
function mockWordPress() {
  const posts = new Map<number, any>();
  let nextId = 100;
  const auth = 'Basic ' + Buffer.from('bot:abcd efgh'.replace(/\s/g, '')).toString('base64');
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const authed = req.headers.authorization === auth;
    const m = url.pathname.match(/^\/wp-json\/wp\/v2\/(posts|pages)(?:\/(\d+))?$/);
    if (url.pathname === '/wp-json/wp/v2/users/me') return authed ? send(200, { slug: 'bot', capabilities: { publish_posts: true, publish_pages: true } }) : send(401, {});
    if (!m) return send(404, {});
    const id = m[2] ? Number(m[2]) : null;
    const view = (p: any) => ({ id: p.id, slug: p.slug, status: p.status, link: `http://wp.test/?p=${p.id}`, modified_gmt: p.modified_gmt, title: { rendered: p.title, raw: p.title }, content: { rendered: p.content, raw: authed ? p.content : undefined } });
    if (req.method === 'GET' && id === null) {
      if (!authed) return send(401, {});
      return send(200, [...posts.values()].filter((p) => p.slug === url.searchParams.get('slug') && p.status !== 'trash').map(view));
    }
    if (req.method === 'GET') {
      const p = posts.get(id!);
      if (!p || (!authed && p.status !== 'publish')) return send(p ? 401 : 404, {});
      return send(200, view(p));
    }
    if (!authed) return send(401, {});
    if (req.method === 'POST') {
      const p = id ? posts.get(id) : { id: nextId++ };
      if (!p) return send(404, {});
      Object.assign(p, body, { modified_gmt: new Date(Date.now() + posts.size).toISOString().slice(0, 19) });
      posts.set(p.id, p);
      return send(id ? 200 : 201, view(p));
    }
    if (req.method === 'DELETE') {
      const p = posts.get(id!);
      if (!p) return send(404, {});
      p.status = 'trash';
      return send(200, view(p));
    }
    send(405, {});
  });
  return new Promise<{ url: string; posts: Map<number, any>; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as any).port}`, posts, close: () => server.close() })),
  );
}

function ctx(base: string, over: Partial<DeliveryContext> = {}): DeliveryContext {
  return {
    publicationId: 'p1',
    idempotencyKey: 'k1',
    operation: 'publish',
    generation: 1,
    revision: 'rev1',
    contentUid: 'api::article.article',
    contentDocumentId: 'doc1',
    locale: 'en',
    snapshot: { id: 'doc1', type: 'article', contentUid: 'api::article.article', locale: 'en', revision: 'rev1', title: 'Hello & welcome', slug: 'hello', body: '# Hi\n\nText', excerpt: 'Short', publishedDate: null, seo: null, site: { id: 's', siteKey: 'site' }, publishedAt: null, updatedAt: null },
    site: { documentId: 's', siteKey: 'site', baseUrl: null },
    destination: { documentId: 'd', name: 'WP', connector: 'wordpress', config: { baseUrl: base, username: 'bot' } },
    secret: 'abcd efgh',
    link: { externalId: null, externalUrl: null, externalVersion: null },
    uncertain: false,
    ...over,
  };
}

test('wordpress: create, verify, update, detect concurrent edit, withdraw', async () => {
  process.env.GCMS_ALLOW_PRIVATE_DESTINATIONS = 'true';
  const wp = await mockWordPress();
  try {
    assert.equal((await wordpressConnector.testConnection({ baseUrl: wp.url, username: 'bot' }, 'abcd efgh')).ok, true);
    assert.equal((await wordpressConnector.testConnection({ baseUrl: wp.url, username: 'bot' }, 'wrong')).ok, false);

    const created = await wordpressConnector.deliver(ctx(wp.url));
    assert.equal(created.outcome, 'accepted');
    const id = created.externalId!;
    const stored = wp.posts.get(Number(id));
    assert.match(stored.content, /<h1>Hi<\/h1>/);
    assert.ok(stored.content.includes(marker('doc1', 'en')));
    assert.equal(stored.excerpt, 'Short');

    const link = { externalId: id, externalUrl: created.externalUrl!, externalVersion: created.externalVersion! };
    assert.equal((await wordpressConnector.verify(ctx(wp.url, { link }))).state, 'verified');

    // Uncertain retry without an acknowledged id adopts the marked record instead of duplicating it.
    const again = await wordpressConnector.deliver(ctx(wp.url, { uncertain: true }));
    assert.equal(again.externalId, id);
    assert.equal(wp.posts.size, 1);

    // Someone edits the post in WordPress -> conflict, no overwrite.
    wp.posts.get(Number(id)).modified_gmt = '2099-01-01T00:00:00';
    wp.posts.get(Number(id)).title = 'Edited in WP';
    await assert.rejects(() => wordpressConnector.deliver(ctx(wp.url, { link: { ...link, externalVersion: again.externalVersion! } })), (e: any) => e.kind === 'conflict');
    assert.equal(wp.posts.get(Number(id)).title, 'Edited in WP');

    // A foreign post with the same slug is never taken over silently.
    wp.posts.set(999, { id: 999, slug: 'other', status: 'publish', content: 'not ours', title: 'x', modified_gmt: '2020-01-01T00:00:00' });
    const foreign = ctx(wp.url, { contentDocumentId: 'doc2', snapshot: { ...ctx(wp.url).snapshot!, id: 'doc2', slug: 'other' } });
    await assert.rejects(() => wordpressConnector.deliver(foreign), (e: any) => e.kind === 'conflict');

    const w = await wordpressConnector.deliver(ctx(wp.url, { operation: 'withdraw', snapshot: null, revision: null, link }));
    assert.equal(w.outcome, 'accepted');
    assert.equal(wp.posts.get(Number(id)).status, 'trash');
    assert.equal((await wordpressConnector.verify(ctx(wp.url, { operation: 'withdraw', snapshot: null, link }))).state, 'verified');
  } finally {
    wp.close();
  }
});
