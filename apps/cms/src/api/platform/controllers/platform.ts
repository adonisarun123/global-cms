import { getConnector, resolveSecretAsync } from '@gcms/connectors';
import { SITE_UID, DEST_UID } from '../../../platform/constants';
import { generateKey, hashKey } from '../../../platform/keys';
import { requestRun } from '../../../platform/imports';
import { listRevisions, rollback } from '../../../platform/review';
import { listWritebacks, resolveConflict } from '../../../platform/writeback';
import { statusForDocument, retry, syncDocument, diagnostics } from '../../../platform/publishing';

const s = () => (globalThis as any).strapi as any;
const TYPES: Record<string, string> = { page: 'api::page.page', article: 'api::article.article' };

export default {
  /** Operational diagnostics: queue depth, publication states, stuck work, unhealthy destinations. */
  async health(ctx: any) {
    const d = await diagnostics();
    ctx.status = d.ok ? 200 : 503;
    ctx.body = { data: d };
  },
  /** Issue new delivery and preview keys. They are returned once and only their hashes are stored. */
  async runDataSource(ctx: any) {
    const r = await requestRun(ctx.params.id);
    if (!r) return ctx.notFound('Data source not found');
    ctx.status = r.queued ? 202 : (r as any).unavailable ? 503 : 422;
    ctx.body = { data: r };
  },
  async dataSourceStatus(ctx: any) {
    const ds = await s().db.query('api::data-source.data-source').findOne({ where: { documentId: ctx.params.id } });
    if (!ds) return ctx.notFound('Data source not found');
    const { secretRef, runToken, ...rest } = ds;
    if (rest.writeBack?.secretRef) rest.writeBack = { ...rest.writeBack, secretRef: '[set]' };
    ctx.body = { data: rest };
  },
  async writebacks(ctx: any) {
    ctx.body = { data: await listWritebacks(ctx.params.id) };
  },
  async resolveWriteback(ctx: any) {
    const r = (ctx.request.body ?? {}).resolution;
    if (!['accept_source', 'overwrite_source'].includes(r)) return ctx.badRequest('resolution must be accept_source or overwrite_source');
    const out = await resolveConflict(ctx.params.id, ctx.params.recordId, r);
    if (!out) return ctx.notFound('Source record not found');
    ctx.body = { data: out };
  },
  async rotateKeys(ctx: any) {
    const site = await s().db.query(SITE_UID).findOne({ where: { documentId: ctx.params.id } });
    if (!site) return ctx.notFound('Site not found');
    const deliveryKey = generateKey('live', site.siteKey);
    const previewKey = generateKey('prev', site.siteKey);
    await s().db.query(SITE_UID).update({ where: { id: site.id }, data: { deliveryKeyHash: hashKey(deliveryKey), previewKeyHash: hashKey(previewKey), keysRotatedAt: new Date() } });
    ctx.set('cache-control', 'no-store');
    ctx.body = { data: { siteKey: site.siteKey, deliveryKey, previewKey, note: 'Store these now. They cannot be shown again; rotate to replace them.' } };
  },
  async publications(ctx: any) {
    const uid = TYPES[ctx.params.type];
    if (!uid) return ctx.badRequest('type must be page or article');
    ctx.body = { data: await statusForDocument(uid, ctx.params.id) };
  },
  async revisions(ctx: any) {
    const uid = TYPES[ctx.params.type];
    if (!uid) return ctx.badRequest('type must be page or article');
    ctx.body = { data: await listRevisions(uid, ctx.params.id, String(ctx.query.locale ?? 'en')) };
  },
  async rollback(ctx: any) {
    const uid = TYPES[ctx.params.type];
    if (!uid) return ctx.badRequest('type must be page or article');
    const b = ctx.request.body ?? {};
    try {
      ctx.body = { data: await rollback(uid, ctx.params.id, String(b.locale ?? 'en'), String(b.revision ?? '')) };
    } catch (e: any) {
      ctx.status = e?.name === 'NotFoundError' ? 404 : 409;
      ctx.body = { error: { status: ctx.status, name: e?.name, message: e?.message } };
    }
  },
  async sync(ctx: any) {
    const uid = TYPES[ctx.params.type];
    if (!uid) return ctx.badRequest('type must be page or article');
    const created = await syncDocument(uid, ctx.params.id);
    ctx.body = { data: { created: created.length } };
  },
  async retry(ctx: any) {
    try {
      const created = await retry(ctx.params.id);
      if (!created) return ctx.notFound('Publication not found');
      ctx.body = { data: { publicationId: created.documentId, generation: created.generation } };
    } catch (e: any) {
      ctx.status = 409;
      ctx.body = { error: { status: 409, name: 'ConflictError', message: e.message } };
    }
  },
  async capabilities(ctx: any) {
    const dest = await s().db.query(DEST_UID).findOne({ where: { documentId: ctx.params.id } });
    if (!dest) return ctx.notFound('Destination not found');
    const c = getConnector(dest.connector);
    ctx.body = { data: { capabilities: c.capabilities(dest.config ?? {}), configProblems: c.validateConfig(dest.config ?? {}) } };
  },
  async testDestination(ctx: any) {
    const dest = await s().db.query(DEST_UID).findOne({ where: { documentId: ctx.params.id } });
    if (!dest) return ctx.notFound('Destination not found');
    let secret: string | null = null;
    try {
      secret = await resolveSecretAsync(dest.secretRef);
    } catch {
      secret = null;
    }
    const result = await getConnector(dest.connector).testConnection(dest.config ?? {}, secret);
    await s().db.query(DEST_UID).update({
      where: { id: dest.id },
      data: { health: result.ok ? 'healthy' : 'unhealthy', lastHealthCheckAt: new Date(), lastHealthMessage: result.message },
    });
    ctx.body = { data: result };
  },
};
