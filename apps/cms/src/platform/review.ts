import { errors } from '@strapi/utils';
import { PUBLISHABLE, SITE_UID } from './constants';
import { serialize } from './serialize';

/**
 * Review and rollback (architecture §7, publication controls).
 *
 * - Sites can require N approvals before anything is published. An approval is
 *   bound to the exact draft revision that was reviewed: editing the draft
 *   afterwards makes the approval stale.
 * - Requester and approvers must be different people (four-eyes).
 * - Every published revision is recorded. Rollback restores a recorded revision
 *   into the draft and publishes it as a *new* delivery generation, so all
 *   destinations converge on it. A revision that was already published once
 *   needs no fresh approval.
 */
const s = () => (globalThis as any).strapi as any;
export const REV_UID = 'api::content-revision.content-revision';
export const APPROVAL_UID = 'api::approval.approval';
export const APPROVE_ACTION = 'api::gcms-approve';

type Any = any;

async function draftOf(uid: string, documentId: string, locale: string) {
  return s().documents(uid).findOne({ documentId, locale, status: 'draft', populate: { seo: true, coverImage: true, site: true } });
}

async function siteOf(entry: Any) {
  if (!entry?.site?.documentId) return null;
  return s().db.query(SITE_UID).findOne({ where: { documentId: entry.site.documentId }, populate: { organization: { populate: { editors: true } } } });
}

export async function draftRevision(uid: string, documentId: string, locale: string) {
  const draft = await draftOf(uid, documentId, locale);
  if (!draft) return null;
  const site = await siteOf(draft);
  return { draft, site, revision: site ? (serialize(uid, draft, site).revision as string) : null };
}

/* -------------------------------------------------------------- revisions */

export async function recordPublished(uid: string, documentId: string, opts: { userId?: number; rolledBackFrom?: string } = {}) {
  const locales: string[] = (await s().plugin('i18n').service('locales').find()).map((l: Any) => l.code);
  for (const locale of locales) {
    const pub = await s().documents(uid).findOne({ documentId, locale, status: 'published', populate: { seo: true, coverImage: true, site: true } });
    if (!pub?.site) continue;
    const site = await s().db.query(SITE_UID).findOne({ where: { documentId: pub.site.documentId } });
    const snap = serialize(uid, pub, site);
    const recordKey = `${uid}|${documentId}|${locale}|${snap.revision}`;
    const existing = await s().db.query(REV_UID).findOne({ where: { recordKey } });
    if (existing) continue;
    try {
      await s().db.query(REV_UID).create({
        data: { recordKey, contentUid: uid, contentDocumentId: documentId, contentLocale: locale, revision: snap.revision, snapshot: snap, publishedById: opts.userId ?? null, rolledBackFrom: opts.rolledBackFrom ?? null },
      });
    } catch {
      /* concurrent insert of the same revision */
    }
    // An approval for this revision has now been consumed.
    await s().db.query(APPROVAL_UID).updateMany({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale, revision: snap.revision, state: 'approved' }, data: { state: 'used' } });
  }
}

export async function listRevisions(uid: string, documentId: string, locale: string) {
  const rows = await s().db.query(REV_UID).findMany({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale }, orderBy: { id: 'desc' } });
  const current = await s().documents(uid).findOne({ documentId, locale, status: 'published', populate: { seo: true, coverImage: true, site: true } });
  let currentRev: string | null = null;
  if (current?.site) currentRev = serialize(uid, current, await s().db.query(SITE_UID).findOne({ where: { documentId: current.site.documentId } })).revision as string;
  return rows.map((r: Any) => ({
    revision: r.revision,
    publishedAt: r.createdAt,
    publishedById: r.publishedById,
    rolledBackFrom: r.rolledBackFrom,
    title: r.snapshot?.title ?? null,
    current: r.revision === currentRev,
  }));
}

async function fieldsFromSnapshot(uid: string, snap: Any) {
  const data: Any = { title: snap.title, slug: snap.slug, body: snap.body, seo: snap.seo ? { ...snap.seo } : null };
  if (snap.coverImage?.hash) {
    const file = await s().db.query('plugin::upload.file').findOne({ where: { hash: snap.coverImage.hash } });
    if (!file) throw new errors.ApplicationError(`The image used by this version (${snap.coverImage.name ?? snap.coverImage.hash}) was deleted from the media library; it cannot be restored.`);
    data.coverImage = file.id;
  } else {
    data.coverImage = null;
  }
  if (PUBLISHABLE[uid] === 'article') {
    data.excerpt = snap.excerpt;
    data.publishedDate = snap.publishedDate ? snap.publishedDate.slice(0, 10) : null;
  }
  return data;
}

/** Restore an earlier published revision and publish it as a new delivery. */
export async function rollback(uid: string, documentId: string, locale: string, revision: string, userId?: number) {
  const rec = await s().db.query(REV_UID).findOne({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale, revision } });
  if (!rec) throw new errors.NotFoundError(`Revision ${revision} was never published for this ${PUBLISHABLE[uid]} (${locale}).`);
  const before = await listRevisions(uid, documentId, locale);
  const fromRev = before.find((r: Any) => r.current)?.revision ?? null;
  await s().documents(uid).update({ documentId, locale, data: await fieldsFromSnapshot(uid, rec.snapshot) });
  await s().documents(uid).publish({ documentId, locale });
  const after = await draftRevision(uid, documentId, locale);
  if (after?.revision !== revision) {
    // The site's own attributes (e.g. siteKey) changed since; the content is restored but hashes differ.
    s().log.info(`[review] rollback of ${documentId} restored content; revision is now ${after?.revision}`);
  }
  await s().db.query(REV_UID).updateMany({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale, revision: after?.revision ?? revision }, data: { rolledBackFrom: fromRev, publishedById: userId ?? null } });
  return { restored: revision, previous: fromRev, revision: after?.revision ?? revision };
}

/* -------------------------------------------------------------- approvals */

export async function requestReview(uid: string, documentId: string, locale: string, userId: number, note?: string) {
  const d = await draftRevision(uid, documentId, locale);
  if (!d?.draft) throw new errors.NotFoundError('Draft not found');
  if (!d.site) throw new errors.ValidationError('Assign the content to a site before requesting review.');
  const where = { contentUid: uid, contentDocumentId: documentId, contentLocale: locale };
  await s().db.query(APPROVAL_UID).updateMany({ where: { ...where, state: { $in: ['pending', 'approved'] }, revision: { $ne: d.revision } }, data: { state: 'stale' } });
  const open = await s().db.query(APPROVAL_UID).findOne({ where: { ...where, revision: d.revision, state: { $in: ['pending', 'approved'] } } });
  if (open) return open;
  return s().db.query(APPROVAL_UID).create({
    data: { ...where, revision: d.revision, state: 'pending', requiredApprovals: d.site.approvalsRequired ?? 1, requestedById: userId, requestNote: note ?? null, decisions: [] },
  });
}

export async function decide(approvalId: string, user: { id: number }, decision: 'approve' | 'reject', comment?: string) {
  const a = await s().db.query(APPROVAL_UID).findOne({ where: { documentId: approvalId } });
  if (!a) throw new errors.NotFoundError('Approval not found');
  if (a.state !== 'pending') throw new errors.ApplicationError(`This review is already ${a.state}.`);
  const d = await draftRevision(a.contentUid, a.contentDocumentId, a.contentLocale);
  if (d?.revision !== a.revision) {
    await s().db.query(APPROVAL_UID).update({ where: { id: a.id }, data: { state: 'stale' } });
    throw new errors.ApplicationError('The draft changed after review was requested. Request a new review of the current draft.');
  }
  if (a.requestedById === user.id) throw new errors.ForbiddenError('You requested this review; someone else has to approve it.');
  const decisions: Any[] = Array.isArray(a.decisions) ? a.decisions : [];
  if (decisions.some((x) => x.userId === user.id)) throw new errors.ApplicationError('You already decided on this review.');
  decisions.push({ userId: user.id, decision, comment: comment ?? null, at: new Date().toISOString() });
  const approvals = decisions.filter((x) => x.decision === 'approve').length;
  const state = decision === 'reject' ? 'rejected' : approvals >= (a.requiredApprovals ?? 1) ? 'approved' : 'pending';
  return s().db.query(APPROVAL_UID).update({ where: { id: a.id }, data: { decisions, state } });
}

/** Publish gate, called by the document middleware before a publish runs. */
export async function assertPublishAllowed(uid: string, documentId: string, locale: string | string[] | undefined) {
  if (process.env.GCMS_APPROVALS === 'off') return;
  const codes: string[] =
    !locale || locale === '*'
      ? (await s().plugin('i18n').service('locales').find()).map((l: Any) => l.code)
      : Array.isArray(locale)
        ? locale
        : [locale];
  for (const code of codes) {
    const d = await draftRevision(uid, documentId, code);
    if (!d?.draft || !d.site?.requireApproval || !d.revision) continue;
    const where = { contentUid: uid, contentDocumentId: documentId, contentLocale: code, revision: d.revision };
    const approved = await s().db.query(APPROVAL_UID).findOne({ where: { ...where, state: { $in: ['approved', 'used'] } } });
    if (approved) continue;
    const publishedBefore = await s().db.query(REV_UID).findOne({ where });
    if (publishedBefore) continue;
    throw new errors.ValidationError(
      `Site "${d.site.name}" requires ${d.site.approvalsRequired ?? 1} approval(s) before publishing. Request a review of this draft (${code}) and have another editor approve it.`,
    );
  }
}

export async function approvalsFor(uid: string, documentId: string, locale: string) {
  return s().db.query(APPROVAL_UID).findMany({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale }, orderBy: { id: 'desc' }, limit: 20 });
}

/** Who may act on a piece of content from the admin: super admins and editors of its organization. */
export async function canAccess(user: Any, uid: string, documentId: string) {
  if (user?.roles?.some((r: Any) => r.code === 'strapi-super-admin')) return true;
  const draft = await draftOf(uid, documentId, (await s().plugin('i18n').service('locales').getDefaultLocale()) ?? 'en');
  const any = draft ?? (await s().documents(uid).findFirst({ filters: { documentId }, populate: { site: true } }));
  const site = await siteOf(any);
  return !!site?.organization?.editors?.some((e: Any) => e.id === user?.id);
}
