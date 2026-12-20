import { CmsClient } from './cms-client';
import { readSource, SchemaChangeError } from './import';

export async function runImport(
  dataSourceId: string,
  deps: { cms: CmsClient; env: NodeJS.ProcessEnv; log?: (msg: string, meta?: Record<string, unknown>) => void },
): Promise<string> {
  const log = deps.log ?? (() => {});
  const claim = await deps.cms.importClaim(dataSourceId);
  if (claim.action !== 'run') {
    log('import not run', { dataSourceId, reason: claim.reason });
    return 'skip';
  }
  const token: string = claim.runToken;
  try {
    const result = await readSource(claim.source, deps.env, {
      batch: (rows) => deps.cms.importBatch(dataSourceId, token, rows),
    });
    const done = await deps.cms.importComplete(dataSourceId, token, result);
    log('import finished', { dataSourceId, ...result.totals, state: done.state });
    return done.state ?? 'done';
  } catch (err: any) {
    const kind = err instanceof SchemaChangeError ? 'schema' : 'error';
    log('import failed', { dataSourceId, kind, error: err?.message });
    await deps.cms.importFail(dataSourceId, token, kind, err?.message ?? String(err)).catch(() => {});
    return kind === 'schema' ? 'paused_schema_change' : 'failed';
  }
}
