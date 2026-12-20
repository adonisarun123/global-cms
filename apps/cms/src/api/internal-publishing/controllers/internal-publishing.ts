import { claim, report, tick } from '../../../platform/publishing';

export default {
  async claim(ctx: any) {
    const kind = ctx.request.body?.kind === 'verify' ? 'verify' : 'deliver';
    ctx.body = await claim(String(ctx.params.id), kind);
  },
  async report(ctx: any) {
    ctx.body = await report(String(ctx.params.id), ctx.request.body ?? {});
  },
  async tick(ctx: any) {
    ctx.body = await tick({ repair: ctx.request.body?.repair === true });
  },
};
