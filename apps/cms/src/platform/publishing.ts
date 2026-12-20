import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { getConnector, supportsContentType } from '@gcms/connectors';
import { PUBLISHABLE, PUB_UID, LINK_UID, DEST_UID, SITE_UID, settings } from './constants';
import { serialize } from './serialize';
import { getQueue, withQueueTimeout } from './queue';

/**
 * Durable publishing core (architecture §10).
 *
 * - Every approved revision becomes a publication *intent* row (outbox) committed
 *   in the CMS database before anything is sent to the queue.
 * - Each (content, locale, destination) pair has a delivery link holding a
 *   monotonically increasing generation. A newer intent supersedes older ones;
 *   a worker may only act on the latest generation and only one attempt per link
 *   holds a lease at a time, so conflicting operations are serialized.
 * - Worker results are accepted only with the lease token they were issued.
 * - Queue dispatch, lease expiry, verification and desired-state repair run in a
 *   scheduler tick, so a queue outage or a crash between commit and dispatch does
 *   not lose intent.
 */

type Any = Record<string, any>;
const s = () => (globalThis as any).strapi as any;

const meta = (uid: string) => s().db.metadata.get(uid);
const table = (uid: string) => meta(uid).tableName as string;
const col = (uid: string, attr: string): string => meta(uid).attributes[attr]?.columnName ?? attr.replace(/[A-Z]/g, (m: string) => `_${m.toLowerCase()}`);

const now = () => new Date();
const plus = (ms: number) => new Date(Date.now() + ms);

export function linkKeyOf(destinationId: string, uid: string, documentId: string, locale: string | null) {
  return `${destinationId}|${uid}|${documentId}|${locale ?? '-'}`;
}

/* ------------------------------------------------------------------ links */

async function getOrCreateLink(p: { linkKey: string; uid: string; documentId: string; locale: string | null; siteId: string; destinationId: string }) {
  const q = s().db.query(LINK_UID);
  const found = await q.findOne({ where: { linkKey: p.linkKey } });
  if (found) return found;
  try {
    return await q.create({
      data: {
        documentId: createId(),
        publishedAt: now(), // non draft-and-publish types are stored as published
        linkKey: p.linkKey,
        contentUid: p.uid,
        contentDocumentId: p.documentId,
        contentLocale: p.locale,
        siteDocumentId: p.siteId,
        destinationDocumentId: p.destinationId,
        latestGeneration: 0,
        lastAckGeneration: 0,
        mappingVersion: 1,
      },
    });
  } catch (err) {
    // Unique index on link_key: another request created it concurrently.
    const again = await q.findOne({ where: { linkKey: p.linkKey } });
    if (again) return again;
    throw err;
  }
}

async function lockLink(trx: any, linkKey: string) {
  return s().db.connection(table(LINK_UID)).transacting(trx).where(col(LINK_UID, 'linkKey'), linkKey).forUpdate().first();
}

/* ---------------------------------------------------------------- intents */

interface IntentInput {
  operation: 'publish' | 'withdraw';
  uid: string;
  documentId: string;
  locale: string | null;
  site: Any; // { documentId, siteKey, organization? }
  destination: Any;
  revision: string | null;
  snapshot: Any | null;
  unsupportedReason?: string;
  force?: boolean; // retry: create a new generation even if the latest matches
}

export async function enqueueIntent(input: IntentInput): Promise<Any | null> {
  const linkKey = linkKeyOf(input.destination.documentId, input.uid, input.documentId, input.locale);
  const link = await getOrCreateLink({
    linkKey,
    uid: input.uid,
    documentId: input.documentId,
    locale: input.locale,
    siteId: input.site.documentId,
    destinationId: input.destination.documentId,
  });

  const created = await s().db.transaction(async ({ trx }: any) => {
    const locked = await lockLink(trx, linkKey);
    const latestRow = await s()
      .db.connection(table(PUB_UID))
      .transacting(trx)
      .where(col(PUB_UID, 'linkKey'), linkKey)
      .orderBy(col(PUB_UID, 'generation'), 'desc')
      .forUpdate()
      .first();
    const latest = latestRow ? await s().db.query(PUB_UID).findOne({ where: { id: latestRow.id } }) : null;

    if (latest && !input.force) {
      const sameOp = latest.operation === input.operation;
      const sameRev = input.operation === 'withdraw' || latest.revision === input.revision;
      const reusable = latest.state !== 'failed' && latest.state !== 'superseded';
      if (sameOp && sameRev && (reusable || (latest.errorKind === 'unsupported' && input.unsupportedReason))) {
        return null; // Repeated request for the same desired state: nothing new to do.
      }
    }
    // Nothing was ever queued for this destination: there is nothing to withdraw.
    if (input.operation === 'withdraw' && !latest) return null;

    const generation = Number(locked[col(LINK_UID, 'latestGeneration')] ?? 0) + 1;
    await s().db.connection(table(LINK_UID)).transacting(trx).where('id', locked.id).update({ [col(LINK_UID, 'latestGeneration')]: generation });

    // Pending work for older generations is now obsolete. A row that is currently
    // 'sending' keeps its lease; its report will be recorded as superseded.
    await s()
      .db.connection(table(PUB_UID))
      .transacting(trx)
      .where(col(PUB_UID, 'linkKey'), linkKey)
      .where(col(PUB_UID, 'generation'), '<', generation)
      .whereIn(col(PUB_UID, 'state'), ['queued', 'uncertain', 'accepted', 'awaiting_visibility'])
      .update({ [col(PUB_UID, 'state')]: 'superseded', [col(PUB_UID, 'completedAt')]: now(), [col(PUB_UID, 'updatedAt')]: now() });

    const orgId = input.site.organization?.documentId ?? 'none';
    const unsupported = !!input.unsupportedReason;
    return s().db.query(PUB_UID).create({
      data: {
        documentId: createId(),
        publishedAt: now(),
        idempotencyKey: [orgId, input.site.documentId, input.destination.documentId, input.uid, input.documentId, input.locale ?? '-', `g${generation}`].join(':'),
        operation: input.operation,
        state: unsupported ? 'failed' : 'queued',
        errorKind: unsupported ? 'unsupported' : null,
        lastError: input.unsupportedReason ?? null,
        contentUid: input.uid,
        contentDocumentId: input.documentId,
        contentLocale: input.locale,
        organizationDocumentId: orgId,
        siteDocumentId: input.site.documentId,
        destinationDocumentId: input.destination.documentId,
        linkKey,
        generation,
        revision: input.revision,
        snapshot: input.snapshot,
        attempts: 0,
        verifyAttempts: 0,
        nextAttemptAt: now(),
        completedAt: unsupported ? now() : null,
      },
    });
  });
  return created;
}

/* ------------------------------------------------- desired state per document */

async function localeCodes(): Promise<string[]> {
  const locales = await s().plugin('i18n').service('locales').find();
  return locales.map((l: Any) => l.code);
}

/**
 * Compare a document's approved (published) state with what each destination
 * should hold, and enqueue the difference. Safe to call repeatedly.
 */
export async function syncDocument(uid: string, documentId: string, locales?: string[]) {
  if (!PUBLISHABLE[uid]) return [];
  const results: Any[] = [];
  for (const locale of locales ?? (await localeCodes())) {
    results.push(...(await syncDocumentLocale(uid, documentId, locale)));
  }
  return results;
}

async function syncDocumentLocale(uid: string, documentId: string, locale: string) {
  const docs = s().documents(uid);
  const populate = { seo: true, coverImage: true, site: { populate: { organization: true } } };
  const published = await docs.findOne({ documentId, locale, status: 'published', populate });
  const draft = published ? null : await docs.findOne({ documentId, locale, status: 'draft', populate: { site: true } });
  const site = published?.site ?? null;

  const links = await s().db.query(LINK_UID).findMany({ where: { contentUid: uid, contentDocumentId: documentId, contentLocale: locale } });
  const linkedDestIds = new Set<string>(links.map((l: Any) => l.destinationDocumentId));

  const destinations: Any[] = [];
  if (site) {
    destinations.push(...(await s().documents(DEST_UID).findMany({ filters: { site: { documentId: site.documentId } }, populate: { site: { populate: { organization: true } } } })));
  }
  for (const id of linkedDestIds) {
    if (!destinations.some((d) => d.documentId === id)) {
      const d = await s().documents(DEST_UID).findOne({ documentId: id, populate: { site: { populate: { organization: true } } } });
      if (d) destinations.push(d);
    }
  }

  const out: Any[] = [];
  for (const dest of destinations) {
    const belongs = site && dest.site?.documentId === site.documentId;
    if (published && belongs) {
      if (!dest.enabled) continue; // Disabled destinations receive nothing new.
      const snapshot = serialize(uid, published, site);
      const caps = getConnector(dest.connector).capabilities(dest.config ?? {});
      const allowedByDest = !Array.isArray(dest.contentTypes) || dest.contentTypes.length === 0 || dest.contentTypes.includes(uid);
      const reason = !supportsContentType(caps, uid)
        ? `The ${dest.connector} connector for "${dest.name}" does not support ${uid}. Supported: ${caps.contentTypes === '*' ? 'all' : caps.contentTypes.join(', ')}.`
        : !allowedByDest
          ? `Destination "${dest.name}" is not configured to receive ${uid}.`
          : undefined;
      if (reason && !linkedDestIds.has(dest.documentId) && !allowedByDest) continue; // never selected for this destination
      const r = await enqueueIntent({ operation: 'publish', uid, documentId, locale, site, destination: dest, revision: snapshot.revision, snapshot, unsupportedReason: reason });
      if (r) out.push(r);
    } else if (linkedDestIds.has(dest.documentId)) {
      // Unpublished, deleted, or moved to another site: withdraw from this destination.
      const destSite = dest.site ?? { documentId: links.find((l: Any) => l.destinationDocumentId === dest.documentId)?.siteDocumentId };
      const r = await enqueueIntent({ operation: 'withdraw', uid, documentId, locale, site: destSite, destination: dest, revision: null, snapshot: null });
      if (r) out.push(r);
    }
  }
  void draft;
  if (out.length) await dispatchDue().catch(() => {});
  return out;
}

/* --------------------------------------------------------------- dispatch */

export async function dispatchDue(limit = 100) {
  const cfg = settings();
  const t = table(PUB_UID);
  const c = (a: string) => col(PUB_UID, a);
  const rows = await s()
    .db.connection(t)
    .whereIn(c('state'), ['queued', 'uncertain', 'accepted', 'awaiting_visibility'])
    .where((q: any) => q.whereNull(c('nextAttemptAt')).orWhere(c('nextAttemptAt'), '<=', now()))
    .where((q: any) => q.whereNull(c('dispatchedAt')).orWhere(c('dispatchedAt'), '<', new Date(Date.now() - cfg.redispatchAfterMs)))
    .orderBy('id', 'asc')
    .limit(limit)
    .select('id', 'document_id', c('state'), c('attempts'), c('verifyAttempts'));
  let dispatched = 0;
  for (const r of rows) {
    const state = r[c('state')];
    const kind = state === 'accepted' || state === 'awaiting_visibility' ? 'verify' : 'deliver';
    const n = kind === 'verify' ? r[c('verifyAttempts')] : r[c('attempts')];
    try {
      await withQueueTimeout(getQueue().add(kind, { publicationId: r.document_id }, { jobId: `${kind}-${r.document_id}-${n}` }));
      await s().db.connection(t).where('id', r.id).update({ [c('dispatchedAt')]: now() });
      dispatched++;
    } catch (err: any) {
      s().log.warn(`[publishing] queue dispatch failed; intent stays durable and will be retried: ${err?.message}`);
      break;
    }
  }
  return dispatched;
}

/** Leases that expired mean a worker died mid-operation: the destination state is uncertain. */
export async function expireLeases() {
  const c = (a: string) => col(PUB_UID, a);
  const n = await s()
    .db.connection(table(PUB_UID))
    .where(c('state'), 'sending')
    .where(c('leaseUntil'), '<', now())
    .update({ [c('state')]: 'uncertain', [c('leaseToken')]: null, [c('dispatchedAt')]: null, [c('nextAttemptAt')]: now(), [c('updatedAt')]: now() });
  // Verification leases simply lapse.
  await s()
    .db.connection(table(PUB_UID))
    .whereIn(c('state'), ['accepted', 'awaiting_visibility'])
    .whereNotNull(c('leaseToken'))
    .where(c('leaseUntil'), '<', now())
    .update({ [c('leaseToken')]: null, [c('dispatchedAt')]: null });
  return n;
}

/** Re-derive desired state for every publishable document and every linked document. */
export async function repairAll() {
  let count = 0;
  for (const uid of Object.keys(PUBLISHABLE)) {
    const ids = new Set<string>();
    const published = await s().documents(uid).findMany({ status: 'published', locale: '*', fields: ['documentId'], limit: 10000 } as any);
    published.forEach((d: Any) => ids.add(d.documentId));
    const links = await s().db.query(LINK_UID).findMany({ where: { contentUid: uid }, select: ['contentDocumentId'] });
    links.forEach((l: Any) => ids.add(l.contentDocumentId));
    for (const id of ids) count += (await syncDocument(uid, id)).length;
  }
  return count;
}

export async function tick(opts: { repair?: boolean } = {}) {
  const expired = await expireLeases();
  const repaired = opts.repair ? await repairAll() : 0;
  const dispatched = await dispatchDue();
  return { expired, repaired, dispatched };
}

/* ------------------------------------------------------------ worker API */

async function buildContext(pub: Any, link: Any, uncertain: boolean) {
  const site = await s().documents(SITE_UID).findOne({ documentId: pub.siteDocumentId });
  const dest = await s().db.query(DEST_UID).findOne({ where: { documentId: pub.destinationDocumentId } });
  return {
    publicationId: pub.documentId,
    idempotencyKey: pub.idempotencyKey,
    operation: pub.operation,
    generation: pub.generation,
    revision: pub.revision,
    contentUid: pub.contentUid,
    contentDocumentId: pub.contentDocumentId,
    locale: pub.contentLocale ?? null,
    snapshot: pub.snapshot ?? null,
    site: { documentId: pub.siteDocumentId, siteKey: site?.siteKey ?? '', baseUrl: site?.baseUrl ?? null },
    destination: { documentId: dest.documentId, name: dest.name, connector: dest.connector, config: dest.config ?? {} },
    secretRef: dest.secretRef ?? null,
    link: {
      externalId: link[col(LINK_UID, 'externalId')] ?? null,
      externalUrl: link[col(LINK_UID, 'externalUrl')] ?? null,
      externalVersion: link[col(LINK_UID, 'externalVersion')] ?? null,
    },
    uncertain,
  };
}

export async function claim(publicationId: string, kind: 'deliver' | 'verify') {
  const cfg = settings();
  const c = (a: string) => col(PUB_UID, a);
  // Looked up outside the transaction: under MySQL REPEATABLE READ a plain read
  // inside it would fix the snapshot before the lock is taken. All decisions
  // below use locking reads, which see the latest committed rows on both engines.
  const pub = await s().db.query(PUB_UID).findOne({ where: { documentId: publicationId } });
  if (!pub) return { action: 'skip', reason: 'unknown publication' };
  return s().db.transaction(async ({ trx }: any) => {
    const link = await lockLink(trx, pub.linkKey);
    const latestGen = Number(link[col(LINK_UID, 'latestGeneration')]);
    const fresh = await s().db.connection(table(PUB_UID)).transacting(trx).where('id', pub.id).forUpdate().first();
    const state = fresh[c('state')];

    const wanted = kind === 'deliver' ? ['queued', 'uncertain'] : ['accepted', 'awaiting_visibility'];
    if (!wanted.includes(state)) return { action: 'skip', reason: `publication is ${state}` };

    if (pub.generation < latestGen) {
      await s().db.connection(table(PUB_UID)).transacting(trx).where('id', pub.id).update({ [c('state')]: 'superseded', [c('completedAt')]: now(), [c('updatedAt')]: now() });
      return { action: 'skip', reason: `superseded by generation ${latestGen}` };
    }

    // Serialize: only one leased attempt per link.
    const busy = await s()
      .db.connection(table(PUB_UID))
      .transacting(trx)
      .where(c('linkKey'), pub.linkKey)
      .whereNot('id', pub.id)
      .whereNotNull(c('leaseToken'))
      .where(c('leaseUntil'), '>', now())
      .forUpdate()
      .first();
    if (busy) return { action: 'retry_later', reason: 'another attempt for this content and destination holds the lease' };
    if (fresh[c('leaseToken')] && new Date(fresh[c('leaseUntil')]) > now()) return { action: 'retry_later', reason: 'lease held' };

    const leaseToken = randomBytes(18).toString('base64url');
    const update: Any = { [c('leaseToken')]: leaseToken, [c('leaseUntil')]: plus(cfg.leaseMs), [c('updatedAt')]: now() };
    if (kind === 'deliver') {
      update[c('state')] = 'sending';
      update[c('attempts')] = Number(fresh[c('attempts')] ?? 0) + 1;
    } else {
      update[c('verifyAttempts')] = Number(fresh[c('verifyAttempts')] ?? 0) + 1;
    }
    await s().db.connection(table(PUB_UID)).transacting(trx).where('id', pub.id).update(update);
    return { action: 'run', leaseToken, context: await buildContext(pub, link, state === 'uncertain') };
  });
}

function backoff(base: number, attempt: number, cap = 300_000) {
  const jitter = Math.floor(Math.random() * base);
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1) + jitter);
}

export async function report(publicationId: string, body: Any) {
  const cfg = settings();
  const c = (a: string) => col(PUB_UID, a);
  const l = (a: string) => col(LINK_UID, a);
  const pub = await s().db.query(PUB_UID).findOne({ where: { documentId: publicationId } });
  if (!pub) return { status: 'unknown', ignored: true };
  return s().db.transaction(async ({ trx }: any) => {
    const link = await lockLink(trx, pub.linkKey);
    const fresh = await s().db.connection(table(PUB_UID)).transacting(trx).where('id', pub.id).forUpdate().first();
    if (!body?.leaseToken || fresh[c('leaseToken')] !== body.leaseToken) {
      // Stale callback from an earlier lease: never let it change state.
      return { status: fresh[c('state')], ignored: true };
    }
    const latestGen = Number(link[l('latestGeneration')]);
    const superseded = pub.generation < latestGen;
    const upd: Any = { [c('leaseToken')]: null, [c('leaseUntil')]: null, [c('dispatchedAt')]: null, [c('updatedAt')]: now() };
    const r = body.result ?? {};

    if (body.kind === 'deliver') {
      if (r.outcome === 'accepted') {
        // A write happened: always record the destination identifiers.
        const linkUpd: Any = {};
        if (r.externalId !== undefined && r.externalId !== null) linkUpd[l('externalId')] = String(r.externalId);
        if (r.externalUrl) linkUpd[l('externalUrl')] = r.externalUrl;
        if (r.externalVersion) linkUpd[l('externalVersion')] = r.externalVersion;
        if (pub.generation >= Number(link[l('lastAckGeneration')] ?? 0)) {
          linkUpd[l('lastAckGeneration')] = pub.generation;
          linkUpd[l('lastAckRevision')] = pub.revision;
          linkUpd[l('lastAckOperation')] = pub.operation;
        }
        if (Object.keys(linkUpd).length) await s().db.connection(table(LINK_UID)).transacting(trx).where('id', link.id).update(linkUpd);

        upd[c('acceptedAt')] = now();
        upd[c('externalId')] = r.externalId ?? null;
        upd[c('externalUrl')] = r.externalUrl ?? null;
        upd[c('externalVersion')] = r.externalVersion ?? null;
        upd[c('detail')] = r.detail ?? null;
        upd[c('lastError')] = null;
        if (superseded) {
          upd[c('state')] = 'superseded';
          upd[c('completedAt')] = now();
        } else if (r.visibility === 'verified') {
          upd[c('state')] = pub.operation === 'withdraw' ? 'withdrawn' : 'verified_live';
          upd[c('completedAt')] = now();
        } else if (r.visibility === 'awaiting') {
          upd[c('state')] = 'awaiting_visibility';
          upd[c('nextAttemptAt')] = plus(cfg.verifyBaseMs);
        } else {
          upd[c('state')] = 'verification_unavailable';
          upd[c('completedAt')] = now();
        }
      } else {
        const attempts = Number(fresh[c('attempts')] ?? 1);
        const retryable = r.errorKind === 'transient' && attempts < cfg.maxAttempts;
        upd[c('lastError')] = String(r.error ?? 'Delivery failed').slice(0, 2000);
        upd[c('errorKind')] = ['transient', 'permanent', 'unsupported', 'visibility'].includes(r.errorKind) ? r.errorKind : r.errorKind === 'conflict' ? 'permanent' : 'transient';
        if (r.errorKind === 'conflict') upd[c('detail')] = 'Destination conflict: review required';
        if (superseded) {
          upd[c('state')] = 'superseded';
          upd[c('completedAt')] = now();
        } else if (retryable) {
          // The write may or may not have happened; the next attempt reconciles first.
          upd[c('state')] = 'uncertain';
          upd[c('nextAttemptAt')] = plus(backoff(cfg.retryBaseMs, attempts));
        } else {
          upd[c('state')] = 'failed';
          upd[c('completedAt')] = now();
        }
      }
    } else {
      const n = Number(fresh[c('verifyAttempts')] ?? 1);
      upd[c('detail')] = r.detail ?? null;
      if (superseded) {
        upd[c('state')] = 'superseded';
        upd[c('completedAt')] = now();
      } else if (r.state === 'verified') {
        upd[c('state')] = pub.operation === 'withdraw' ? 'withdrawn' : 'verified_live';
        upd[c('completedAt')] = now();
      } else if (r.state === 'unavailable') {
        upd[c('state')] = 'verification_unavailable';
        upd[c('completedAt')] = now();
      } else if (n >= cfg.maxVerifyAttempts) {
        upd[c('state')] = 'failed';
        upd[c('errorKind')] = 'visibility';
        upd[c('lastError')] = `Accepted by the destination but not visible after ${n} checks: ${r.detail ?? ''}`.slice(0, 2000);
        upd[c('completedAt')] = now();
      } else {
        upd[c('state')] = 'awaiting_visibility';
        upd[c('nextAttemptAt')] = plus(backoff(cfg.verifyBaseMs, n));
      }
    }
    await s().db.connection(table(PUB_UID)).transacting(trx).where('id', pub.id).update(upd);
    return { status: upd[c('state')] ?? fresh[c('state')] };
  });
}

/* --------------------------------------------------------- status & retry */

export async function statusForDocument(uid: string, documentId: string) {
  const pubs = await s().db.query(PUB_UID).findMany({
    where: { contentUid: uid, contentDocumentId: documentId },
    orderBy: [{ generation: 'desc' }],
  });
  const byLink = new Map<string, Any>();
  for (const p of pubs) if (!byLink.has(p.linkKey)) byLink.set(p.linkKey, p);
  const latest = [...byLink.values()];
  const dests = await s().db.query(DEST_UID).findMany({ where: { documentId: { $in: latest.map((p) => p.destinationDocumentId) } } });
  return latest.map((p) => ({
    destination: { id: p.destinationDocumentId, name: dests.find((d: Any) => d.documentId === p.destinationDocumentId)?.name ?? null },
    locale: p.contentLocale,
    publicationId: p.documentId,
    operation: p.operation,
    state: p.state,
    generation: p.generation,
    revision: p.revision,
    attempts: p.attempts,
    externalId: p.externalId,
    externalUrl: p.externalUrl,
    lastError: p.lastError,
    errorKind: p.errorKind,
    detail: p.detail,
    acceptedAt: p.acceptedAt,
    completedAt: p.completedAt,
  }));
}

/** Explicit editor retry of a failed publication: a new generation with the same desired state. */
export async function retry(publicationId: string) {
  const pub = await s().db.query(PUB_UID).findOne({ where: { documentId: publicationId } });
  if (!pub) return null;
  if (pub.state !== 'failed' && pub.state !== 'verification_unavailable') throw new Error(`Only failed publications can be retried (state is ${pub.state})`);
  const latest = await s().db.query(PUB_UID).findOne({ where: { linkKey: pub.linkKey }, orderBy: { generation: 'desc' } });
  if (latest.id !== pub.id) throw new Error('A newer publication exists for this content and destination');
  const site = await s().documents(SITE_UID).findOne({ documentId: pub.siteDocumentId, populate: { organization: true } });
  const destination = await s().db.query(DEST_UID).findOne({ where: { documentId: pub.destinationDocumentId } });
  const created = await enqueueIntent({
    operation: pub.operation,
    uid: pub.contentUid,
    documentId: pub.contentDocumentId,
    locale: pub.contentLocale,
    site,
    destination,
    revision: pub.revision,
    snapshot: pub.snapshot,
    force: true,
  });
  await dispatchDue().catch(() => {});
  return created;
}

/** Create the DB-level uniqueness guarantees the publishing protocol relies on. */
export async function ensureIndexes() {
  const db = s().db.connection;
  const specs = [
    { t: table(PUB_UID), c: col(PUB_UID, 'idempotencyKey'), name: 'gcms_pub_idem_uq', unique: true },
    { t: table(LINK_UID), c: col(LINK_UID, 'linkKey'), name: 'gcms_link_key_uq', unique: true },
    { t: table(PUB_UID), c: col(PUB_UID, 'linkKey'), name: 'gcms_pub_link_idx', unique: false },
    { t: table(PUB_UID), c: col(PUB_UID, 'state'), name: 'gcms_pub_state_idx', unique: false },
    { t: table('api::source-record.source-record'), c: col('api::source-record.source-record', 'recordKey'), name: 'gcms_src_key_uq', unique: true },
  ];
  for (const spec of specs) {
    try {
      await db.schema.alterTable(spec.t, (tb: any) => (spec.unique ? tb.unique([spec.c], { indexName: spec.name }) : tb.index([spec.c], spec.name)));
    } catch (err: any) {
      if (!/exist|duplicate/i.test(err?.message ?? '')) s().log.warn(`[publishing] could not create index ${spec.name}: ${err?.message}`);
    }
  }
}

/* ------------------------------------------------------------ diagnostics */

export async function diagnostics() {
  const c = (a: string) => col(PUB_UID, a);
  const t = table(PUB_UID);
  const byState = await s().db.connection(t).select(c('state')).count({ n: '*' }).groupBy(c('state'));
  const states: Record<string, number> = {};
  for (const r of byState) states[r[c('state')]] = Number(r.n);
  const oldest = await s()
    .db.connection(t)
    .whereIn(c('state'), ['queued', 'uncertain', 'sending'])
    .min({ at: 'created_at' })
    .first();
  const oldestPendingSeconds = oldest?.at ? Math.round((Date.now() - new Date(oldest.at).getTime()) / 1000) : 0;
  let queue: Record<string, number> | { error: string };
  try {
    queue = await withQueueTimeout(getQueue().getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'));
  } catch (err: any) {
    queue = { error: err?.message ?? 'queue unavailable' };
  }
  const unhealthyDestinations = await s().db.query(DEST_UID).findMany({ where: { health: 'unhealthy' }, select: ['documentId', 'name', 'lastHealthMessage'] });
  const queueOk = !('error' in queue);
  return {
    ok: queueOk,
    database: s().config.get('database.connection.client'),
    queue,
    publications: states,
    needsAction: (states.failed ?? 0) + (states.verification_unavailable ?? 0),
    oldestPendingSeconds,
    unhealthyDestinations,
    checkedAt: new Date().toISOString(),
  };
}
