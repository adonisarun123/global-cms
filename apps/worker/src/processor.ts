import { getConnector, resolveSecretAsync, ConnectorError, type DeliveryResult, type VerifyResult } from '@gcms/connectors';
import { CmsClient } from './cms-client';

export interface JobData {
  publicationId: string;
}

export interface ProcessorDeps {
  cms: CmsClient;
  workerId: string;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * Executes one durable publication job. Safe to run more than once for the same
 * job (BullMQ is at-least-once): the CMS grants a lease only to the latest
 * generation of a content/destination link, rejects superseded work, and the
 * connector looks up an existing destination record before re-writing after an
 * uncertain attempt.
 */
export async function processJob(kind: 'deliver' | 'verify', data: JobData, deps: ProcessorDeps): Promise<string> {
  const log = deps.log ?? (() => {});
  const claim = await deps.cms.claim(data.publicationId, kind, deps.workerId);
  if (claim.action !== 'run' || !claim.context || !claim.leaseToken) {
    log('job not run', { publicationId: data.publicationId, kind, action: claim.action, reason: claim.reason });
    return claim.action;
  }
  const { secretRef, ...rest } = claim.context;
  let secret: string | null = null;
  try {
    secret = await resolveSecretAsync(secretRef, deps.env ?? process.env);
  } catch (e: any) {
    secret = null;
  }
  const ctx = { ...rest, secret };
  const connector = getConnector(ctx.destination.connector);

  if (kind === 'verify') {
    let result: VerifyResult;
    try {
      result = await connector.verify(ctx);
    } catch (e: any) {
      result = { state: 'not_yet', detail: e?.message ?? String(e) };
    }
    const r = await deps.cms.reportVerification(data.publicationId, claim.leaseToken, result);
    log('verification reported', { publicationId: data.publicationId, state: result.state, status: r.status });
    return r.status;
  }

  let result: DeliveryResult;
  try {
    result = await connector.deliver(ctx);
  } catch (e: any) {
    const kindOf = e instanceof ConnectorError ? e.kind : 'transient';
    result = { outcome: 'failed', errorKind: kindOf, error: e?.message ?? String(e), visibility: 'unavailable' };
  }
  const r = await deps.cms.reportDelivery(data.publicationId, claim.leaseToken, result);
  log('delivery reported', { publicationId: data.publicationId, outcome: result.outcome, status: r.status, errorKind: result.errorKind });
  return r.status;
}
