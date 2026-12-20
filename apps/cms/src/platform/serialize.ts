import { createHash } from 'node:crypto';
import { PUBLISHABLE } from './constants';

/**
 * The delivery contract. Websites and connectors receive this shape, never raw
 * database rows, so both database profiles produce identical output
 * (architecture §8, §11). Missing vs null is explicit: every field is present,
 * absent values are null.
 */
export function serialize(uid: string, entry: any, site: { documentId: string; siteKey: string }) {
  const type = PUBLISHABLE[uid];
  const base: Record<string, unknown> = {
    id: entry.documentId,
    type,
    contentUid: uid,
    locale: entry.locale ?? null,
    title: entry.title ?? null,
    slug: entry.slug ?? null,
    body: entry.body ?? null,
    seo: entry.seo
      ? {
          metaTitle: entry.seo.metaTitle ?? null,
          metaDescription: entry.seo.metaDescription ?? null,
          canonicalUrl: entry.seo.canonicalUrl ?? null,
          noIndex: entry.seo.noIndex ?? false,
        }
      : null,
    coverImage: mediaOf(entry.coverImage),
    site: { id: site.documentId, siteKey: site.siteKey },
  };
  if (type === 'article') {
    base.excerpt = entry.excerpt ?? null;
    base.publishedDate = entry.publishedDate ? new Date(entry.publishedDate).toISOString() : null;
  }
  // The revision identifies approved content, not where media happens to be served
  // from: hashing the media URL would change every revision when the CMS host or
  // storage domain changes (e.g. after migration). The file hash covers the bytes.
  const cover = base.coverImage as any;
  const revision = revisionOf({ ...base, coverImage: cover ? { ...cover, url: undefined } : null });
  return {
    ...base,
    revision,
    publishedAt: entry.publishedAt ? new Date(entry.publishedAt).toISOString() : null,
    updatedAt: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : null,
  };
}

/** Content-addressed revision: identical approved content => identical revision. */
export function revisionOf(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex').slice(0, 32);
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const keys = Object.keys(v as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`;
}

/** Slugs are compared in normalized form (Unicode NFC, lower case). */
export function normalizeSlug(slug: string): string {
  return slug.normalize('NFC').trim().toLowerCase();
}

/**
 * Media in the contract: absolute URL (local uploads are prefixed with
 * GCMS_MEDIA_BASE_URL or the server URL), plus the content hash so a change of
 * file is a change of revision and destinations can de-duplicate uploads.
 */
export function mediaOf(file: any) {
  if (!file || !file.url) return null;
  const strapi = (globalThis as any).strapi;
  const base = (process.env.GCMS_MEDIA_BASE_URL ?? strapi?.config?.get?.('server.url') ?? '').replace(/\/$/, '');
  return {
    url: /^https?:\/\//.test(file.url) ? file.url : `${base}${file.url}`,
    alternativeText: file.alternativeText ?? null,
    width: file.width ?? null,
    height: file.height ?? null,
    mime: file.mime ?? null,
    hash: file.hash ?? null,
    name: file.name ?? null,
  };
}
