import { errors } from '@strapi/utils';
import { PUBLISHABLE } from './constants';
import { normalizeSlug } from './serialize';
import { syncDocument } from './publishing';
import { assertPublishAllowed, recordPublished } from './review';
import { onPublished } from './writeback';

const s = () => (globalThis as any).strapi as any;

/**
 * Document Service middleware:
 *  - enforces slug uniqueness per site and locale (normalized), and
 *  - turns publish / unpublish / delete into durable publication intents.
 * If intent creation fails after the publish committed, the scheduler's repair
 * pass re-derives the desired state, so the approval is not lost.
 */
export function registerDocumentMiddleware(strapi: any) {
  strapi.documents.use(async (context: any, next: () => Promise<any>) => {
    const { uid, action, params } = context;
    if (!PUBLISHABLE[uid]) return next();

    if ((action === 'create' || action === 'update') && params?.data) {
      await assertUniqueSlug(uid, params);
    }

    if (action === 'publish' && params?.documentId) {
      await assertPublishAllowed(uid, params.documentId, params.locale);
    }

    const result = await next();

    if (action === 'publish') {
      const documentId = params?.documentId ?? result?.documentId;
      if (documentId) {
        try {
          await recordPublished(uid, documentId);
        } catch (err: any) {
          strapi.log.warn(`[review] could not record published revision for ${documentId}: ${err?.message}`);
        }
        try {
          await onPublished(uid, documentId);
        } catch (err: any) {
          strapi.log.warn(`[writeback] could not record write-back for ${documentId}: ${err?.message}`);
        }
      }
    }

    if (['publish', 'unpublish', 'delete', 'discardDraft'].includes(action)) {
      const documentId = params?.documentId ?? result?.documentId;
      if (documentId) {
        try {
          await syncDocument(uid, documentId);
        } catch (err: any) {
          strapi.log.error(`[publishing] could not record publication intent for ${uid} ${documentId}; repair pass will retry: ${err?.message}`);
        }
      }
    }
    return result;
  });
}

async function assertUniqueSlug(uid: string, params: any) {
  const data = params.data;
  let slug: string | undefined = data.slug;
  let siteId: string | undefined = typeof data.site === 'string' ? data.site : data.site?.documentId ?? data.site?.connect?.[0]?.documentId;
  if (!slug && !siteId) return;
  const locale = params.locale ?? (await s().plugin('i18n').service('locales').getDefaultLocale());
  if (params.documentId && (!slug || !siteId)) {
    const current = await s().documents(uid).findOne({ documentId: params.documentId, locale, populate: { site: true } });
    slug = slug ?? current?.slug;
    siteId = siteId ?? current?.site?.documentId;
  }
  if (!slug || !siteId) return;
  const normalized = normalizeSlug(slug);
  if (normalized !== slug) data.slug = normalized;
  const clash = await s().documents(uid).findFirst({
    locale,
    filters: { slug: normalized, site: { documentId: siteId }, ...(params.documentId ? { documentId: { $ne: params.documentId } } : {}) },
  });
  if (clash) throw new errors.ValidationError(`Slug "${normalized}" is already used by another ${PUBLISHABLE[uid]} on this site (${locale}).`);
}
