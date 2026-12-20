import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { revisionOf, normalizeSlug } from './serialize';
import { getQueue, withQueueTimeout } from './queue';

/**
 * External data import (architecture §6 mode C, delivery phase 5).
 *
 * The worker reads an approved table/view with read-only credentials and sends
 * rows here; the CMS maps them into its own content. The source stays
 * authoritative for mapped fields and is never written to. Each source row keeps
 * a stable mapping (source-record) so reruns update instead of duplicating.
 */
const s = () => (globalThis as any).strapi as any;
const DS_UID = 'api::data-source.data-source';
const SR_UID = 'api::source-record.source-record';
const TARGET: Record<string, string> = { page: 'api::page.page', article: 'api::article.article' };
const RUN_LEASE_MS = 10 * 60_000;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const MAPPABLE: Record<string, string[]> = {
  page: ['title', 'slug', 'body', 'seo.metaTitle', 'seo.metaDescription'],
  article: ['title', 'slug', 'body', 'excerpt', 'publishedDate', 'seo.metaTitle', 'seo.metaDescription'],
};

/** Mapping: { field: "column" } or { field: { template: "{col} – {other}" } }. Returns problems. */
export function validateMapping(ds: any): string[] {
  const errs: string[] = [];
  for (const k of ['relationName', 'idColumn']) if (!IDENT.test(String(ds[k] ?? ''))) errs.push(`${k} must be a plain SQL identifier`);
  if (ds.schemaName && !IDENT.test(ds.schemaName)) errs.push('schemaName must be a plain SQL identifier');
  const m = ds.fieldMapping;
  if (!m || typeof m !== 'object') return [...errs, 'fieldMapping is required'];
  for (const req of ['title', 'slug']) if (!m[req]) errs.push(`fieldMapping.${req} is required`);
  for (const [field, spec] of Object.entries<any>(m)) {
    if (!MAPPABLE[ds.targetContentType]?.includes(field)) errs.push(`fieldMapping.${field} is not a mappable ${ds.targetContentType} field`);
    for (const c of columnsOf(spec)) if (!IDENT.test(c)) errs.push(`fieldMapping.${field} references invalid column "${c}"`);
  }
  errs.push(...validateWriteBack(ds));
  return errs;
}

/**
 * Controlled write-back (mode E). `writeBack = { enabled, secretRef, fields: ["seo.metaDescription"] }`.
 * Each listed CMS field must be mapped to a single plain column (not a template,
 * not the id column, not the slug). Those fields become CMS-owned: imports set
 * them only when creating content, and publishing writes them back.
 */
export function ownedFields(ds: any): Record<string, string> {
  const wb = ds?.writeBack;
  if (!wb?.enabled || !Array.isArray(wb.fields)) return {};
  const out: Record<string, string> = {};
  for (const f of wb.fields) if (typeof ds.fieldMapping?.[f] === 'string') out[f] = ds.fieldMapping[f];
  return out;
}

export function validateWriteBack(ds: any): string[] {
  const wb = ds?.writeBack;
  if (!wb || !wb.enabled) return [];
  const errs: string[] = [];
  if (typeof wb.secretRef !== 'string' || !wb.secretRef) errs.push('writeBack.secretRef is required (a separate credential with UPDATE on the owned columns only)');
  if (!Array.isArray(wb.fields) || !wb.fields.length) errs.push('writeBack.fields must list the CMS fields to write back');
  for (const f of wb.fields ?? []) {
    const col = ds.fieldMapping?.[f];
    if (typeof col !== 'string') errs.push(`writeBack field ${f} must be mapped to a single column (templates cannot be written back)`);
    else if (col === ds.idColumn) errs.push(`writeBack field ${f} maps to the id column, which is never written`);
    if (f === 'slug') errs.push('slug cannot be written back');
  }
  return errs;
}

export const norm = (v: any): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));

function columnsOf(spec: any): string[] {
  if (typeof spec === 'string') return [spec];
  if (spec && typeof spec.template === 'string') return [...spec.template.matchAll(/\{(\w+)\}/g)].map((x: any) => x[1]);
  return [];
}

export function requiredColumns(ds: any): string[] {
  const cols = new Set<string>([ds.idColumn]);
  for (const spec of Object.values(ds.fieldMapping ?? {})) columnsOf(spec).forEach((c) => cols.add(c));
  return [...cols];
}

function valueOf(spec: any, row: Record<string, any>): any {
  const fmt = (v: any) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v));
  if (typeof spec === 'string') return row[spec] ?? null;
  return spec.template.replace(/\{(\w+)\}/g, (_: string, c: string) => fmt(row[c]));
}

function mapRow(ds: any, row: Record<string, any>) {
  const data: Record<string, any> = {};
  const seo: Record<string, any> = {};
  for (const [field, spec] of Object.entries<any>(ds.fieldMapping)) {
    let v = valueOf(spec, row);
    if (field === 'slug') v = normalizeSlug(String(v ?? '')).replace(/[^\p{L}\p{N}/-]+/gu, '-').replace(/^-+|-+$/g, '');
    if (field === 'publishedDate' && v) v = new Date(v).toISOString();
    if (field.startsWith('seo.')) seo[field.slice(4)] = v === null ? null : String(v);
    else data[field] = v === null ? null : field === 'publishedDate' ? v : String(v);
  }
  if (Object.keys(seo).length) data.seo = seo;
  return data;
}

/* -------------------------------------------------------------- triggers */

export async function requestRun(dataSourceId: string) {
  const ds = await s().db.query(DS_UID).findOne({ where: { documentId: dataSourceId } });
  if (!ds) return null;
  const problems = validateMapping(ds);
  if (problems.length) {
    await s().db.query(DS_UID).update({ where: { id: ds.id }, data: { runState: 'failed', lastRunMessage: problems.join('; ') } });
    return { queued: false, problems };
  }
  await s().db.query(DS_UID).update({ where: { id: ds.id }, data: { runState: 'queued' } });
  try {
    await withQueueTimeout(getQueue().add('import', { dataSourceId }, { jobId: `import-${dataSourceId}-${Date.now()}` }));
  } catch (err: any) {
    await s().db.query(DS_UID).update({ where: { id: ds.id }, data: { runState: ds.runState ?? 'idle' } });
    return { queued: false, problems: [`Could not queue the run: ${err?.message}`], unavailable: true };
  }
  return { queued: true };
}

/* ------------------------------------------------------------ worker API */

export async function claimRun(dataSourceId: string) {
  return s().db.transaction(async ({ trx }: any) => {
    const row = await s().db.connection('data_sources').transacting(trx).where('document_id', dataSourceId).forUpdate().first();
    if (!row) return { action: 'skip', reason: 'unknown data source' };
    const ds = await s().db.query(DS_UID).findOne({ where: { id: row.id }, populate: { site: true } });
    if (!ds.enabled) return { action: 'skip', reason: 'data source disabled' };
    if (ds.runState === 'running' && ds.runStartedAt && Date.now() - new Date(ds.runStartedAt).getTime() < RUN_LEASE_MS) {
      return { action: 'skip', reason: 'a run is already in progress' };
    }
    const runToken = randomBytes(18).toString('base64url');
    await s().db.query(DS_UID).update({ where: { id: ds.id }, data: { runState: 'running', runToken, runStartedAt: new Date() } });
    return {
      action: 'run',
      runToken,
      source: {
        engine: ds.engine,
        secretRef: ds.secretRef,
        schemaName: ds.schemaName ?? null,
        relationName: ds.relationName,
        idColumn: ds.idColumn,
        columns: requiredColumns(ds),
        previousFingerprint: ds.schemaFingerprint ?? null,
      },
    };
  });
}

async function authorizeRun(dataSourceId: string, runToken: string) {
  const ds = await s().db.query(DS_UID).findOne({ where: { documentId: dataSourceId }, populate: { site: true } });
  if (!ds || ds.runState !== 'running' || !runToken || ds.runToken !== runToken) return null;
  return ds;
}

export async function failRun(dataSourceId: string, runToken: string, kind: 'schema' | 'error', message: string) {
  const ds = await authorizeRun(dataSourceId, runToken);
  if (!ds) return { ignored: true };
  await s().db.query(DS_UID).update({
    where: { id: ds.id },
    data: { runState: kind === 'schema' ? 'paused_schema_change' : 'failed', runToken: null, lastRunAt: new Date(), lastRunMessage: String(message).slice(0, 2000) },
  });
  return { state: kind === 'schema' ? 'paused_schema_change' : 'failed' };
}

export async function applyBatch(dataSourceId: string, runToken: string, rows: Array<Record<string, any>>) {
  const ds = await authorizeRun(dataSourceId, runToken);
  if (!ds) return { ignored: true };
  const uid = TARGET[ds.targetContentType];
  const locale = ds.locale ?? 'en';
  const stats = { created: 0, updated: 0, unchanged: 0, errors: [] as string[], conflicts: [] as string[] };
  for (const row of rows) {
    const sourceRecordId = String(row[ds.idColumn]);
    const recordKey = `${ds.documentId}|${sourceRecordId}`;
    try {
      const full = mapRow(ds, row);
      const owned = ownedFields(ds);
      const data: Record<string, any> = { ...full, ...(full.seo ? { seo: { ...full.seo } } : {}) };
      for (const f of Object.keys(owned)) {
        if (f.startsWith('seo.')) delete data.seo?.[f.slice(4)];
        else delete data[f];
      }
      const hash = revisionOf({ data, mappingVersion: ds.mappingVersion ?? 1 });
      const rec = await s().db.query(SR_UID).findOne({ where: { recordKey } });
      // CMS-owned columns: a change made directly in the source is a conflict, never silently imported.
      let conflict: string | null = rec?.conflict ?? null;
      if (rec && Object.keys(owned).length) {
        const synced = rec.syncedValues ?? {};
        const changed = Object.values(owned).filter((c) => c in synced && norm(row[c]) !== synced[c]);
        if (changed.length && !conflict) {
          conflict = `Source changed CMS-owned column(s) ${changed.join(', ')} outside the platform; resolve before writing back.`;
          stats.conflicts.push(`row ${sourceRecordId}: ${conflict}`);
        }
        if (conflict !== (rec.conflict ?? null)) await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { conflict } });
      }
      const docs = s().documents(uid);
      const exists = rec?.contentDocumentId ? await docs.findOne({ documentId: rec.contentDocumentId, locale }) : null;
      if (rec && exists && rec.contentHash === hash && !rec.deleted) {
        await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { lastSeenAt: new Date() } });
        stats.unchanged++;
        continue;
      }
      let documentId: string;
      if (exists) {
        // Keep CMS-owned values as they are in the CMS (components are replaced as a whole on update).
        const current = Object.keys(owned).length ? await docs.findOne({ documentId: rec.contentDocumentId, locale, populate: { seo: true } }) : null;
        const payload: Record<string, any> = { ...data, ...(data.seo ? { seo: { ...data.seo } } : {}) };
        for (const f of Object.keys(owned)) {
          if (f.startsWith('seo.')) {
            const { id: _id, ...currentSeo } = current?.seo ?? {};
            payload.seo = { ...currentSeo, ...(payload.seo ?? {}), [f.slice(4)]: current?.seo?.[f.slice(4)] ?? null };
          } else payload[f] = current?.[f] ?? null;
        }
        await docs.update({ documentId: rec.contentDocumentId, locale, data: payload });
        documentId = rec.contentDocumentId;
        stats.updated++;
      } else {
        const created = await docs.create({ locale, data: { ...full, site: ds.site?.documentId } });
        documentId = created.documentId;
        stats.created++;
      }
      if (ds.autoPublish) await docs.publish({ documentId, locale });
      const recData: any = { contentDocumentId: documentId, contentHash: hash, mappingVersion: ds.mappingVersion ?? 1, deleted: false, lastSeenAt: new Date() };
      if (!exists && Object.keys(owned).length) recData.syncedValues = Object.fromEntries(Object.values(owned).map((c) => [c, norm(row[c])]));
      if (rec) await s().db.query(SR_UID).update({ where: { id: rec.id }, data: recData });
      else
        await s()
          .db.query(SR_UID)
          .create({ data: { documentId: createId(), publishedAt: new Date(), recordKey, dataSourceDocumentId: ds.documentId, sourceRecordId, contentUid: uid, ...recData } });
    } catch (err: any) {
      stats.errors.push(`row ${sourceRecordId}: ${err?.message ?? err}`);
    }
  }
  return stats;
}

export async function completeRun(dataSourceId: string, runToken: string, body: { seenIds: string[]; fingerprint: string; totals: Record<string, number>; errorSamples?: string[] }) {
  const ds = await authorizeRun(dataSourceId, runToken);
  if (!ds) return { ignored: true };
  const uid = TARGET[ds.targetContentType];
  const locale = ds.locale ?? 'en';
  const seen = new Set((body.seenIds ?? []).map(String));
  const all = await s().db.query(SR_UID).findMany({ where: { dataSourceDocumentId: ds.documentId, deleted: false } });
  let removed = 0;
  for (const rec of all) {
    if (seen.has(rec.sourceRecordId)) continue;
    // Row disappeared from the source.
    if (ds.deletePolicy === 'unpublish' && rec.contentDocumentId) {
      try {
        await s().documents(uid).unpublish({ documentId: rec.contentDocumentId, locale });
      } catch {
        /* already unpublished */
      }
    }
    await s().db.query(SR_UID).update({ where: { id: rec.id }, data: { deleted: true } });
    removed++;
  }
  const stats = { ...(body.totals ?? {}), removed };
  const hadErrors = Number(body.totals?.errors ?? 0) > 0;
  await s().db.query(DS_UID).update({
    where: { id: ds.id },
    data: {
      runState: hadErrors ? 'failed' : 'succeeded',
      runToken: null,
      lastRunAt: new Date(),
      lastRunStats: stats,
      schemaFingerprint: body.fingerprint,
      lastRunMessage: Number(body.totals?.conflicts ?? 0) > 0 && !hadErrors ? `Imported with ${body.totals.conflicts} write-back conflict(s): ${(body.errorSamples ?? []).join(' | ').slice(0, 1500)}` : hadErrors ? `Completed with ${body.totals.errors} row error(s): ${(body.errorSamples ?? []).join(' | ').slice(0, 1500)}` : `Imported: ${JSON.stringify(stats)}`,
    },
  });
  return { state: hadErrors ? 'failed' : 'succeeded', stats };
}

/* ------------------------------------------------------------- scheduling */

/**
 * Called from the CMS scheduler. Data sources with `scheduleEverySeconds` run on
 * that interval. The state change to `queued` is a conditional update, so with
 * several CMS instances only one of them enqueues a given run. Sources paused by
 * a schema change wait for a person to fix the mapping and run them manually.
 */
export async function scheduleDueImports() {
  const minInterval = Number(process.env.GCMS_IMPORT_MIN_INTERVAL_S ?? 60);
  const t = s().db.metadata.get(DS_UID).tableName;
  const rows = await s().db.connection(t).where('enabled', true).where('schedule_every_seconds', '>', 0).select('id', 'document_id', 'run_state', 'last_run_at', 'run_started_at', 'schedule_every_seconds');
  let queued = 0;
  for (const r of rows) {
    const every = Math.max(minInterval, Number(r.schedule_every_seconds)) * 1000;
    const last = r.last_run_at ? new Date(r.last_run_at).getTime() : 0;
    const stuck = r.run_state === 'running' && r.run_started_at && Date.now() - new Date(r.run_started_at).getTime() > RUN_LEASE_MS;
    const idle = ['idle', 'succeeded', 'failed', null].includes(r.run_state) || stuck;
    if (!idle || Date.now() - last < every) continue;
    const n = await s().db.connection(t).where('id', r.id).where((q: any) => q.whereIn('run_state', ['idle', 'succeeded', 'failed', 'running']).orWhereNull('run_state')).where('run_state', r.run_state ?? null).update({ run_state: 'queued' }).catch(() => 0);
    if (!n) continue;
    try {
      await withQueueTimeout(getQueue().add('import', { dataSourceId: r.document_id }, { jobId: `import-${r.document_id}-${Date.now()}` }));
      queued++;
    } catch {
      await s().db.connection(t).where('id', r.id).update({ run_state: r.run_state ?? 'idle' });
    }
  }
  return queued;
}
