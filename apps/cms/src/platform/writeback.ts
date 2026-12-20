import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { getQueue, withQueueTimeout } from './queue';
import { norm, ownedFields } from './imports';

/**
 * Controlled write-back (architecture §6 mode E, delivery phase 6).
 *
 * Only for data sources that opt in, only the fields they declare CMS-owned,
 * only UPDATE of an existing row (never insert or delete), with a separate
 * credential. Every write is a durable record, executed by the worker in one
 * transaction as compare-and-set: the row is locked, the owned columns must
 * still hold the last value both sides agreed on, otherwise nothing is written
 * and the record is marked as a conflict for a person to resolve.
 */
const s = () => (globalThis as any).strapi as any;
const WB_UID = 'api::writeback.writeback';
const SR_UID = 'api::source-record.source-record';
const DS_UID = 'api::data-source.data-source';
const LEASE_MS = Number(process.env.GCMS_WRITEBACK_LEASE_MS ?? 60_000);
const MAX_ATTEMPTS = Number(process.env.GCMS_WRITEBACK_MAX_ATTEMPTS ?? 5);

function valueAt(entry: any, field: string) {
  return field.startsWith('seo.') ? entry?.seo?.[field.slice(4)] ?? null : entry?.[field] ?? null;
}

/** Called after a publish. Creates a write-back when CMS-owned values differ from the source. */
export async function onPublished(uid: string, documentId: string) {
  const recs = await s().db.query(SR_UID).findMany({ where: { contentUid: uid, contentDocumentId: documentId, deleted: false } });
  const created: any[] = [];
  for (const rec of recs) {
    const ds = await s().db.query(DS_UID).findOne({ where: { documentId: rec.dataSourceDocumentId } });
    const owned = ownedFields(ds);
    if (!ds?.enabled || !Object.keys(owned).length) continue;
    const entry = await s().documents(uid).findOne({ documentId, locale: ds.locale ?? 'en', status: 'published', populate: { seo: true } });
    if (!entry) continue;
    const values: Record<string, string | null> = {};
    for (const [field, col] of Object.entries(owned)) values[col] = norm(valueAt(entry, field));
    const expected = rec.syncedValues ?? {};
    if (Object.entries(values).every(([c, v]) => expected[c] === v)) continue; // nothing new to write
    // A newer intent replaces queued ones for the same row.
    await s().db.query(WB_UID).updateMany({ where: { dataSourceDocumentId: ds.documentId, sourceRecordId: rec.sourceRecordId, state: 'queued' }, data: { state: 'skipped', lastError: 'Superseded by a newer publish' } });
    const wb = await s().db.query(WB_UID).create({
      data: { documentId: createId(), dataSourceDocumentId: ds.documentId, sourceRecordId: rec.sourceRecordId, contentUid: uid, contentDocumentId: documentId, values, expected, state: 'queued', attempts: 0 },
    });
    created.push(wb);
  }
  if (created.length) await dispatchWritebacks().catch(() => {});
  return created;
}

export async function dispatchWritebacks() {
  const t = s().db.metadata.get(WB_UID).tableName;
  // Expired leases: the worker died mid-write; the CAS makes a re-run safe.
  await s().db.connection(t).where('state', 'running').where('lease_until', '<', new Date()).update({ state: 'queued', dispatched_at: null, lease_token: null });
  const rows = await s()
    .db.connection(t)
    .where('state', 'queued')
    .where((q: any) => q.whereNull('dispatched_at').orWhere('dispatched_at', '<', new Date(Date.now() - LEASE_MS)))
    .orderBy('id')
    .limit(100)
    .select('id', 'document_id', 'attempts');
  for (const r of rows) {
    try {
      await withQueueTimeout(getQueue().add('writeback', { writebackId: r.document_id }, { jobId: `writeback-${r.document_id}-${r.attempts}` }));
      await s().db.connection(t).where('id', r.id).update({ dispatched_at: new Date() });
    } catch {
      break;
    }
  }
}

export async function claimWriteback(id: string) {
  return s().db.transaction(async ({ trx }: any) => {
    const t = s().db.metadata.get(WB_UID).tableName;
    const row = await s().db.connection(t).transacting(trx).where('document_id', id).forUpdate().first();
    if (!row || row.state !== 'queued') return { action: 'skip', reason: row ? `state ${row.state}` : 'unknown' };
    const wb = await s().db.query(WB_UID).findOne({ where: { id: row.id } });
    const ds = await s().db.query(DS_UID).findOne({ where: { documentId: wb.dataSourceDocumentId } });
    if (!ds?.enabled || !ds.writeBack?.enabled) {
      await s().db.query(WB_UID).update({ where: { id: wb.id }, data: { state: 'skipped', lastError: 'Write-back disabled for this data source' } });
      return { action: 'skip', reason: 'write-back disabled' };
    }
    const leaseToken = randomBytes(18).toString('base64url');
    await s().db.query(WB_UID).update({ where: { id: wb.id }, data: { state: 'running', leaseToken, leaseUntil: new Date(Date.now() + LEASE_MS), attempts: (wb.attempts ?? 0) + 1 } });
    return {
      action: 'run',
      leaseToken,
      target: { engine: ds.engine, secretRef: ds.writeBack.secretRef, schemaName: ds.schemaName ?? null, relationName: ds.relationName, idColumn: ds.idColumn, id: wb.sourceRecordId },
      values: wb.values,
      expected: wb.expected,
    };
  });
}

export async function reportWriteback(id: string, leaseToken: string, result: { outcome: 'applied' | 'conflict' | 'failed'; current?: any; error?: string; transient?: boolean }) {
  const wb = await s().db.query(WB_UID).findOne({ where: { documentId: id } });
  if (!wb || wb.state !== 'running' || !leaseToken || wb.leaseToken !== leaseToken) return { ignored: true };
  const rec = await s().db.query(SR_UID).findOne({ where: { recordKey: `${wb.dataSourceDocumentId}|${wb.sourceRecordId}` } });
  if (result.outcome === 'applied') {
    await s().db.query(WB_UID).update({ where: { id: wb.id }, data: { state: 'applied', appliedAt: new Date(), leaseToken: null, lastError: null } });
    if (rec) await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { syncedValues: { ...(rec.syncedValues ?? {}), ...wb.values }, conflict: null } });
    return { state: 'applied' };
  }
  if (result.outcome === 'conflict') {
    const msg = `The source row changed since the last sync (now ${JSON.stringify(result.current ?? {})}); nothing was written.`;
    await s().db.query(WB_UID).update({ where: { id: wb.id }, data: { state: 'conflict', current: result.current ?? null, lastError: msg, leaseToken: null } });
    if (rec) await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { conflict: msg } });
    return { state: 'conflict' };
  }
  const retry = result.transient && (wb.attempts ?? 0) < MAX_ATTEMPTS;
  await s().db.query(WB_UID).update({ where: { id: wb.id }, data: { state: retry ? 'queued' : 'failed', dispatchedAt: null, leaseToken: null, lastError: String(result.error ?? 'failed').slice(0, 2000) } });
  return { state: retry ? 'queued' : 'failed' };
}

/**
 * Resolve a conflict by accepting the source's current values as the agreed
 * baseline (the next publish writes over them) or by re-queuing the last write.
 */
export async function resolveConflict(dataSourceId: string, sourceRecordId: string, resolution: 'accept_source' | 'overwrite_source') {
  const rec = await s().db.query(SR_UID).findOne({ where: { recordKey: `${dataSourceId}|${sourceRecordId}` } });
  if (!rec) return null;
  const last = await s().db.query(WB_UID).findOne({ where: { dataSourceDocumentId: dataSourceId, sourceRecordId, state: 'conflict' }, orderBy: { id: 'desc' } });
  const current = last?.current ?? null;
  if (resolution === 'accept_source') {
    await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { syncedValues: { ...(rec.syncedValues ?? {}), ...(current ?? {}) }, conflict: null } });
    if (last) await s().db.query(WB_UID).update({ where: { id: last.id }, data: { state: 'skipped' } });
    return { resolved: 'accept_source' };
  }
  if (!last || !current) return { resolved: 'nothing to overwrite' };
  await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { syncedValues: { ...(rec.syncedValues ?? {}), ...current }, conflict: null } });
  await s().db.query(WB_UID).update({ where: { id: last.id }, data: { state: 'queued', expected: current, dispatchedAt: null, lastError: null } });
  await dispatchWritebacks().catch(() => {});
  return { resolved: 'overwrite_source' };
}

export async function listWritebacks(dataSourceId: string) {
  const rows = await s().db.query(WB_UID).findMany({ where: { dataSourceDocumentId: dataSourceId }, orderBy: { id: 'desc' }, limit: 100 });
  return rows.map(({ leaseToken, ...r }: any) => r);
}
