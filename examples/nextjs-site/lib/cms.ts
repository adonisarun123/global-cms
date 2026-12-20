import 'server-only';
import { createClient, type ContentItem } from '@gcms/delivery-client';
import { marked } from 'marked';
import type { Metadata } from 'next';

/** Server-only: the delivery key must never reach the browser bundle. */
export const cms = createClient({
  baseUrl: process.env.CMS_URL ?? 'http://localhost:1337',
  deliveryKey: process.env.CMS_DELIVERY_KEY ?? '',
  previewKey: process.env.CMS_PREVIEW_KEY,
});

/**
 * Editors are trusted platform users and the platform stores Markdown. If you
 * accept content from less trusted sources, sanitize the HTML here.
 */
export function renderMarkdown(md: string | null): string {
  return marked.parse(md ?? '', { async: false }) as string;
}

/** SEO fields plus the revision marker the platform uses to verify visibility. */
export function metadataFor(item: ContentItem): Metadata {
  return {
    title: item.seo?.metaTitle ?? item.title,
    description: item.seo?.metaDescription ?? item.excerpt ?? undefined,
    alternates: item.seo?.canonicalUrl ? { canonical: item.seo.canonicalUrl } : undefined,
    robots: item.seo?.noIndex ? { index: false, follow: false } : undefined,
    other: { 'gcms-revision': item.revision },
    openGraph: item.coverImage ? { images: [{ url: item.coverImage.url, alt: item.coverImage.alternativeText ?? undefined }] } : undefined,
  };
}
