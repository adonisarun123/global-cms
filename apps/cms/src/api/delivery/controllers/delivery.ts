import { SITE_UID } from '../../../platform/constants';
import { parseKey, hashMatches } from '../../../platform/keys';
import { serialize, normalizeSlug } from '../../../platform/serialize';

const s = () => (globalThis as any).strapi as any;

async function authenticate(ctx: any, kind: 'live' | 'prev') {
  const parsed = parseKey(ctx.get('authorization'));
  if (!parsed || parsed.kind !== kind) return null;
  const site = await s().db.query(SITE_UID).findOne({ where: { siteKey: parsed.siteKey } });
  if (!site) return null;
  return hashMatches(parsed.key, kind === 'live' ? site.deliveryKeyHash : site.previewKeyHash) ? site : null;
}

function unauthorized(ctx: any) {
  ctx.status = 401;
  ctx.set('www-authenticate', 'Bearer');
  ctx.body = { error: { status: 401, name: 'UnauthorizedError', message: 'A valid site key is required' } };
}

async function resolveLocale(ctx: any, site: any): Promise<string | null> {
  const codes: string[] = (await s().plugin('i18n').service('locales').find()).map((l: any) => l.code);
  const requested = (ctx.query.locale as string | undefined) ?? site.defaultLocale ?? (await s().plugin('i18n').service('locales').getDefaultLocale());
  if (!codes.includes(requested)) {
    ctx.status = 400;
    ctx.body = { error: { status: 400, name: 'ValidationError', message: `Unknown locale "${requested}". Available: ${codes.join(', ')}` } };
    return null;
  }
  return requested;
}

function cacheHeaders(ctx: any, preview: boolean, revision?: string) {
  ctx.set('vary', 'Authorization');
  if (preview) ctx.set('cache-control', 'private, no-store');
  // Bounded shared caching so withdrawn content cannot be served indefinitely.
  else ctx.set('cache-control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=60');
  if (revision) ctx.set('etag', `"${revision}"`);
}

function one(uid: string, kind: 'live' | 'prev') {
  return async (ctx: any) => {
    const site = await authenticate(ctx, kind);
    if (!site) return unauthorized(ctx);
    const locale = await resolveLocale(ctx, site);
    if (!locale) return;
    const slug = normalizeSlug(decodeURIComponent(String(ctx.params.slug ?? '')));
    const entry = await s()
      .documents(uid)
      .findFirst({ locale, status: kind === 'live' ? 'published' : 'draft', filters: { slug, site: { documentId: site.documentId } }, populate: { seo: true, coverImage: true } });
    if (!entry) {
      ctx.status = 404;
      ctx.body = { error: { status: 404, name: 'NotFoundError', message: 'Not found' } };
      return;
    }
    const data = serialize(uid, entry, site);
    cacheHeaders(ctx, kind === 'prev', data.revision);
    if (kind === 'live' && ctx.get('if-none-match') === `"${data.revision}"`) {
      ctx.status = 304;
      return;
    }
    ctx.body = { data, meta: { preview: kind === 'prev' } };
  };
}

function list(uid: string, sort: string) {
  return async (ctx: any) => {
    const site = await authenticate(ctx, 'live');
    if (!site) return unauthorized(ctx);
    const locale = await resolveLocale(ctx, site);
    if (!locale) return;
    const page = Math.max(1, Number.parseInt(String(ctx.query.page ?? '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(ctx.query.pageSize ?? '25'), 10) || 25));
    const filters = { site: { documentId: site.documentId } };
    const docs = s().documents(uid);
    const [items, total] = await Promise.all([
      docs.findMany({ locale, status: 'published', filters, populate: { seo: true, coverImage: true }, sort, start: (page - 1) * pageSize, limit: pageSize }),
      docs.count({ locale, status: 'published', filters }),
    ]);
    cacheHeaders(ctx, false);
    ctx.body = { data: items.map((e: any) => serialize(uid, e, site)), meta: { page, pageSize, total } };
  };
}

export default {
  async site(ctx: any) {
    const site = await authenticate(ctx, 'live');
    if (!site) return unauthorized(ctx);
    const locales = (await s().plugin('i18n').service('locales').find()).map((l: any) => l.code);
    cacheHeaders(ctx, false);
    ctx.body = { data: { id: site.documentId, siteKey: site.siteKey, name: site.name, baseUrl: site.baseUrl ?? null, defaultLocale: site.defaultLocale ?? 'en', locales } };
  },
  listPages: list('api::page.page', 'title:asc'),
  listArticles: list('api::article.article', 'publishedDate:desc'),
  getPage: one('api::page.page', 'live'),
  getArticle: one('api::article.article', 'live'),
  previewPage: one('api::page.page', 'prev'),
  previewArticle: one('api::article.article', 'prev'),
};
