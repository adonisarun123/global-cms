import { marked } from 'marked';
import type { Connector, ConnectorCapabilities, DeliveryContext, DeliveryResult, VerifyResult } from './contract';
import { ConnectorError, classifyStatus } from './contract';
import { http, expectOk, assertAllowedUrl } from './http';

/**
 * WordPress connector (connection mode B: publish into an existing CMS).
 *
 * Uses the core WordPress REST API with an Application Password.
 * config: {
 *   baseUrl: "https://wp.example",
 *   username: "editor-bot",
 *   postTypes?: { "api::article.article": "posts", "api::page.page": "pages" },
 *   conflictPolicy?: "fail" | "overwrite"   // default "fail"
 * }
 * secret: the Application Password.
 *
 * Supported: title, slug, body (Markdown rendered to HTML), excerpt (posts), publish date,
 * cover image (uploaded once to the media library, de-duplicated by content hash, set
 * as the featured image with its alt text).
 * Not supported: SEO plugin fields (Yoast/RankMath), page-builder layouts, images inside the body.
 * Platform-managed records carry an HTML marker comment so that an uncertain retry
 * can find the record it may already have created instead of duplicating it.
 */
const DEFAULT_TYPES: Record<string, string> = {
  'api::article.article': 'posts',
  'api::page.page': 'pages',
};

export const marker = (documentId: string, locale: string | null) => `<!-- gcms:${documentId}:${locale ?? 'default'} -->`;

function api(ctx: { destination: { config: any } } | any, path: string): string {
  const base = String((ctx.destination?.config ?? ctx).baseUrl).replace(/\/$/, '');
  return `${base}/wp-json/wp/v2${path}`;
}

function authHeaders(config: any, secret: string | null): Record<string, string> {
  if (!secret) throw new ConnectorError('WordPress application password could not be resolved', 'permanent');
  return {
    authorization: 'Basic ' + Buffer.from(`${config.username}:${secret.replace(/\s+/g, '')}`).toString('base64'),
    'content-type': 'application/json',
  };
}

function postTypeFor(config: any, uid: string): string | null {
  return ({ ...DEFAULT_TYPES, ...(config?.postTypes ?? {}) } as Record<string, string>)[uid] ?? null;
}

function toWordPress(ctx: DeliveryContext) {
  const s = ctx.snapshot!;
  const html = marked.parse(s.body ?? '', { async: false }) as string;
  const out: Record<string, unknown> = {
    title: s.title,
    slug: s.slug.replace(/\//g, '-'),
    content: `${marker(ctx.contentDocumentId, ctx.locale)}\n${html}`,
    status: 'publish',
  };
  if (s.excerpt) out.excerpt = s.excerpt;
  if (s.publishedDate) out.date_gmt = new Date(s.publishedDate).toISOString().replace(/\.\d{3}Z$/, '');
  return out;
}

const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif' };

/**
 * Ensure the cover image exists in the WordPress media library and return its id.
 * Files are named after their content hash, so a retry or a republish finds the
 * earlier upload instead of creating a duplicate.
 */
async function ensureMedia(ctx: DeliveryContext, headers: Record<string, string>): Promise<number> {
  const img = ctx.snapshot?.coverImage;
  if (!img) return 0;
  const key = `gcms-${String(img.hash ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40)}`;
  if (key === 'gcms-') throw new ConnectorError('Cover image has no content hash', 'permanent');
  const found = await http(api(ctx, `/media?slug=${encodeURIComponent(key)}&context=edit`), { headers });
  await expectOk(found, 'WordPress media lookup');
  const list = (await found.json()) as any[];
  let id: number | null = list[0]?.id ?? null;
  if (!id) {
    const src = await http(img.url, { timeoutMs: 30000 });
    await expectOk(src, 'Downloading the cover image from the CMS');
    const len = Number(src.headers.get('content-length') ?? 0);
    if (len > MAX_MEDIA_BYTES) throw new ConnectorError(`Cover image is larger than ${MAX_MEDIA_BYTES} bytes`, 'permanent');
    const bytes = new Uint8Array(await src.arrayBuffer());
    if (bytes.byteLength > MAX_MEDIA_BYTES) throw new ConnectorError(`Cover image is larger than ${MAX_MEDIA_BYTES} bytes`, 'permanent');
    const mime = img.mime ?? src.headers.get('content-type') ?? 'application/octet-stream';
    const up = await http(api(ctx, '/media'), {
      method: 'POST',
      headers: { authorization: headers.authorization, 'content-type': mime, 'content-disposition': `attachment; filename="${key}.${EXT[mime] ?? 'bin'}"` },
      body: bytes,
      timeoutMs: 60000,
    });
    if (!up.ok) throw new ConnectorError(`WordPress media upload failed with HTTP ${up.status}: ${(await up.text()).slice(0, 200)}`, classifyStatus(up.status));
    id = ((await up.json()) as any).id as number;
  }
  if (img.alternativeText != null) {
    const alt = await http(api(ctx, `/media/${id}`), { method: 'POST', headers, body: JSON.stringify({ alt_text: img.alternativeText }) });
    await expectOk(alt, 'WordPress media alt text');
  }
  return id!;
}

async function findExisting(ctx: DeliveryContext, type: string, headers: Record<string, string>) {
  if (ctx.link.externalId) {
    const res = await http(api(ctx, `/${type}/${ctx.link.externalId}?context=edit`), { headers });
    if (res.status === 404 || res.status === 410) return null;
    await expectOk(res, 'WordPress lookup');
    const rec: any = await res.json();
    return rec.status === 'trash' ? { ...rec, trashed: true } : rec;
  }
  // No acknowledged id: look for a record carrying our marker (crash recovery / uncertain retry).
  const slug = ctx.snapshot?.slug.replace(/\//g, '-');
  if (!slug) return null;
  const res = await http(api(ctx, `/${type}?slug=${encodeURIComponent(slug)}&status=publish,draft,private,pending,future&context=edit`), { headers });
  await expectOk(res, 'WordPress slug lookup');
  const list: any[] = (await res.json()) as any[];
  const ours = list.find((r) => String(r?.content?.raw ?? '').includes(marker(ctx.contentDocumentId, ctx.locale)));
  if (ours) return ours;
  if (list.length) {
    throw new ConnectorError(
      `WordPress already has a ${type} with slug "${slug}" that is not managed by this platform. Choose ownership during onboarding before publishing over it.`,
      'conflict',
    );
  }
  return null;
}

export const wordpressConnector: Connector = {
  type: 'wordpress',
  capabilities(config): ConnectorCapabilities {
    const types = { ...DEFAULT_TYPES, ...(config?.postTypes ?? {}) };
    return {
      connector: 'wordpress',
      version: '1.0.0',
      operations: ['publish', 'withdraw'],
      contentTypes: Object.keys(types),
      fields: {
        supported: ['title', 'slug', 'body', 'excerpt', 'publishedDate', 'coverImage (featured image)'],
        unsupported: ['seo (SEO plugin fields)', 'images inside the body', 'page-builder layouts', 'custom fields/meta'],
      },
      locales: false,
      media: true,
      preview: false,
      verification: 'full',
      conflictDetection: true,
      authentication: 'WordPress Application Password (HTTP Basic over HTTPS)',
      timeoutMs: 20000,
      maxPayloadBytes: 2_000_000,
      notes: [
        'Withdrawal moves the record to the WordPress trash (recoverable in WordPress).',
        'Edits made in WordPress after the last platform write are detected; with conflictPolicy "fail" the publication stops for review.',
      ],
    };
  },
  validateConfig(config) {
    const errs: string[] = [];
    if (!config?.baseUrl) errs.push('config.baseUrl is required');
    else {
      try {
        assertAllowedUrl(config.baseUrl);
      } catch (e: any) {
        errs.push(e.message);
      }
    }
    if (!config?.username) errs.push('config.username is required');
    return errs;
  },
  async testConnection(config, secret) {
    const errs = this.validateConfig(config);
    if (errs.length) return { ok: false, message: errs.join('; ') };
    try {
      const res = await http(api(config, '/users/me?context=edit'), { headers: authHeaders(config, secret) });
      if (!res.ok) return { ok: false, message: `WordPress rejected the credentials (HTTP ${res.status})` };
      const me: any = await res.json();
      const caps = me?.capabilities ?? {};
      if (!caps.publish_posts) return { ok: false, message: `User ${me?.slug} cannot publish posts` };
      return { ok: true, message: `Authenticated as ${me?.slug}; publish_posts=${!!caps.publish_posts}, publish_pages=${!!caps.publish_pages}` };
    } catch (e: any) {
      return { ok: false, message: e.message };
    }
  },
  async deliver(ctx): Promise<DeliveryResult> {
    const cfg = ctx.destination.config;
    const type = postTypeFor(cfg, ctx.contentUid);
    if (!type) throw new ConnectorError(`No WordPress post type mapped for ${ctx.contentUid}`, 'unsupported');
    const headers = authHeaders(cfg, ctx.secret);

    if (ctx.operation === 'withdraw') {
      if (!ctx.link.externalId) return { outcome: 'accepted', visibility: 'verified', detail: 'Nothing was published at this destination' };
      const res = await http(api(ctx, `/${type}/${ctx.link.externalId}`), { method: 'DELETE', headers });
      if (res.status !== 404 && res.status !== 410) await expectOk(res, 'WordPress withdrawal');
      return { outcome: 'accepted', visibility: 'awaiting', externalId: ctx.link.externalId };
    }

    const existing = await findExisting(ctx, type, headers);
    if (existing && !existing.trashed && ctx.link.externalVersion && existing.modified_gmt && existing.modified_gmt !== ctx.link.externalVersion) {
      if ((cfg.conflictPolicy ?? 'fail') === 'fail') {
        throw new ConnectorError(
          `WordPress ${type} #${existing.id} was edited at ${existing.modified_gmt} after the platform's last write (${ctx.link.externalVersion}). Review before overwriting.`,
          'conflict',
        );
      }
    }
    const payload = toWordPress(ctx);
    payload.featured_media = await ensureMedia(ctx, headers);
    const url = existing ? api(ctx, `/${type}/${existing.id}`) : api(ctx, `/${type}`);
    const res = await http(url, { method: 'POST', headers, body: JSON.stringify(payload), timeoutMs: 20000 });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      throw new ConnectorError(`WordPress write failed with HTTP ${res.status}: ${text}`, classifyStatus(res.status));
    }
    const rec: any = await res.json();
    return {
      outcome: 'accepted',
      visibility: 'awaiting',
      externalId: String(rec.id),
      externalUrl: rec.link ?? null,
      externalVersion: rec.modified_gmt ?? null,
    };
  },
  async verify(ctx): Promise<VerifyResult> {
    const type = postTypeFor(ctx.destination.config, ctx.contentUid);
    if (!type || !ctx.link.externalId) return { state: 'unavailable', detail: 'No WordPress record id recorded' };
    // Unauthenticated read = what the public can see.
    const res = await http(api(ctx, `/${type}/${ctx.link.externalId}`));
    if (ctx.operation === 'withdraw') {
      if ([401, 403, 404, 410].includes(res.status)) return { state: 'verified', detail: `public API returns HTTP ${res.status}` };
      return { state: 'not_yet', detail: `still publicly readable (HTTP ${res.status})` };
    }
    if (!res.ok) return { state: 'not_yet', detail: `public API returns HTTP ${res.status}` };
    const rec: any = await res.json();
    if (rec.status && rec.status !== 'publish') return { state: 'not_yet', detail: `status ${rec.status}` };
    // Our write recorded WordPress's modified_gmt; the public record must show that version (or a later edit).
    if (ctx.link.externalVersion && rec.modified_gmt && rec.modified_gmt < ctx.link.externalVersion) {
      return { state: 'not_yet', detail: `public record is older (${rec.modified_gmt}) than the delivered write (${ctx.link.externalVersion})` };
    }
    return { state: 'verified', detail: `published at ${rec.link}` };
  },
};
