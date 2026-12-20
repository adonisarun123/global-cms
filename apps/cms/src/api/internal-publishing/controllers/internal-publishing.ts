import { claim, report, tick } from '../../../platform/publishing';
import { claimRun, applyBatch, failRun, completeRun } from '../../../platform/imports';
import { claimWriteback, reportWriteback } from '../../../platform/writeback';

export default {
  async claim(ctx: any) {
    const kind = ctx.request.body?.kind === 'verify' ? 'verify' : 'deliver';
    ctx.body = await claim(String(ctx.params.id), kind);
  },
  async report(ctx: any) {
    ctx.body = await report(String(ctx.params.id), ctx.request.body ?? {});
  },
  async writebackClaim(ctx: any) {
    ctx.body = await claimWriteback(String(ctx.params.id));
  },
  async writebackReport(ctx: any) {
    const b = ctx.request.body ?? {};
    ctx.body = await reportWriteback(String(ctx.params.id), b.leaseToken, b.result ?? {});
  },
  async importClaim(ctx: any) {
    ctx.body = await claimRun(String(ctx.params.id));
  },
  async importBatch(ctx: any) {
    const b = ctx.request.body ?? {};
    ctx.body = await applyBatch(String(ctx.params.id), b.runToken, Array.isArray(b.rows) ? b.rows : []);
  },
  async importFail(ctx: any) {
    const b = ctx.request.body ?? {};
    ctx.body = await failRun(String(ctx.params.id), b.runToken, b.kind === 'schema' ? 'schema' : 'error', b.message ?? 'Import failed');
  },
  async importComplete(ctx: any) {
    const b = ctx.request.body ?? {};
    ctx.body = await completeRun(String(ctx.params.id), b.runToken, b);
  },
  async tick(ctx: any) {
    ctx.body = await tick({ repair: ctx.request.body?.repair === true });
  },
};
