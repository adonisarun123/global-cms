/**
 * Global CMS delivery client.
 *
 * Use it on the server (Server Components, route handlers, build scripts).
 * The delivery key identifies one site and grants read access to that site's
 * approved, published content only. Never ship it to a browser bundle.
 */
export interface Seo {
  metaTitle: string | null;
  metaDescription: string | null;
  canonicalUrl: string | null;
  noIndex: boolean;
}

export interface Media {
  url: string;
  alternativeText: string | null;
  width: number | null;
  height: number | null;
  mime: string | null;
  hash: string | null;
  name: string | null;
}

export interface ContentItem {
  id: string;
  type: 'page' | 'article';
  locale: string | null;
  revision: string;
  title: string;
  slug: string;
  body: string | null;
  excerpt?: string | null;
  publishedDate?: string | null;
  seo: Seo | null;
  coverImage: Media | null;
  publishedAt: string | null;
  updatedAt: string | null;
}

export interface ListResult<T> {
  data: T[];
  meta: { page: number; pageSize: number; total: number };
}

export interface ClientOptions {
  baseUrl: string;
  deliveryKey: string;
  previewKey?: string;
  fetch?: typeof fetch;
  /** Extra init passed to fetch (e.g. Next.js `{ next: { tags: [...] } }`). */
  fetchInit?: Record<string, unknown>;
}

export class DeliveryError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export function createClient(opts: ClientOptions) {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/$/, '') + '/api/delivery/v1';

  async function get<T>(path: string, params: Record<string, string | number | undefined>, preview = false): Promise<T | null> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    const key = preview ? opts.previewKey : opts.deliveryKey;
    if (!key) throw new DeliveryError(preview ? 'previewKey is required for preview requests' : 'deliveryKey is required', 0);
    const res = await f(`${base}${preview ? '/preview' : ''}${path}${qs.size ? `?${qs}` : ''}`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      ...(opts.fetchInit ?? {}),
    } as RequestInit);
    if (res.status === 404) return null;
    if (!res.ok) throw new DeliveryError(`Delivery API returned HTTP ${res.status}`, res.status);
    return (await res.json()) as T;
  }

  return {
    async site() {
      return get<{ data: { id: string; siteKey: string; name: string; baseUrl: string | null; defaultLocale: string; locales: string[] } }>('/site', {});
    },
    async getPage(slug: string, o: { locale?: string; preview?: boolean } = {}) {
      const r = await get<{ data: ContentItem }>(`/pages/${encodeURIComponent(slug)}`, { locale: o.locale }, o.preview);
      return r?.data ?? null;
    },
    async getArticle(slug: string, o: { locale?: string; preview?: boolean } = {}) {
      const r = await get<{ data: ContentItem }>(`/articles/${encodeURIComponent(slug)}`, { locale: o.locale }, o.preview);
      return r?.data ?? null;
    },
    async listPages(o: { locale?: string; page?: number; pageSize?: number } = {}) {
      return (await get<ListResult<ContentItem>>('/pages', o)) ?? { data: [], meta: { page: 1, pageSize: 0, total: 0 } };
    },
    async listArticles(o: { locale?: string; page?: number; pageSize?: number } = {}) {
      return (await get<ListResult<ContentItem>>('/articles', o)) ?? { data: [], meta: { page: 1, pageSize: 0, total: 0 } };
    },
  };
}

export type DeliveryClient = ReturnType<typeof createClient>;

/** HTML meta tag value websites should render so connectors can verify visibility. */
export function revisionMeta(item: Pick<ContentItem, 'revision'>) {
  return { name: 'gcms-revision', content: item.revision };
}
