import type { DeliveryContext, DeliveryResult, VerifyResult } from '@gcms/connectors';

export interface ClaimResponse {
  action: 'run' | 'skip' | 'retry_later';
  reason?: string;
  leaseToken?: string;
  context?: Omit<DeliveryContext, 'secret'> & { secretRef: string | null };
}

/**
 * The worker never reads or writes CMS tables directly. It talks to the CMS's
 * internal publishing API, which owns the schema and enforces generation /
 * lease rules (architecture §4: one schema owner, no competing ORM).
 */
export class CmsClient {
  constructor(private baseUrl: string, private token: string) {}

  private async call<T>(path: string, body: unknown, prefix = '/api/internal/publishing'): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${prefix}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gcms-worker-token': this.token },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`CMS internal API ${path} returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }

  claim(publicationId: string, kind: 'deliver' | 'verify', workerId: string) {
    return this.call<ClaimResponse>(`/publications/${encodeURIComponent(publicationId)}/claim`, { kind, workerId });
  }

  reportDelivery(publicationId: string, leaseToken: string, result: DeliveryResult) {
    return this.call<{ status: string }>(`/publications/${encodeURIComponent(publicationId)}/report`, { kind: 'deliver', leaseToken, result });
  }

  reportVerification(publicationId: string, leaseToken: string, result: VerifyResult) {
    return this.call<{ status: string }>(`/publications/${encodeURIComponent(publicationId)}/report`, { kind: 'verify', leaseToken, result });
  }

  importClaim(dataSourceId: string) {
    return this.call<any>(`/${encodeURIComponent(dataSourceId)}/claim`, {}, '/api/internal/imports');
  }

  importBatch(dataSourceId: string, runToken: string, rows: Record<string, any>[]) {
    return this.call<any>(`/${encodeURIComponent(dataSourceId)}/batch`, { runToken, rows }, '/api/internal/imports');
  }

  importFail(dataSourceId: string, runToken: string, kind: 'schema' | 'error', message: string) {
    return this.call<any>(`/${encodeURIComponent(dataSourceId)}/fail`, { runToken, kind, message }, '/api/internal/imports');
  }

  importComplete(dataSourceId: string, runToken: string, body: { seenIds: string[]; fingerprint: string; totals: Record<string, number>; errorSamples?: string[] }) {
    return this.call<any>(`/${encodeURIComponent(dataSourceId)}/complete`, { runToken, ...body }, '/api/internal/imports');
  }

  writebackClaim(id: string) {
    return this.call<any>(`/${encodeURIComponent(id)}/claim`, {}, '/api/internal/writebacks');
  }

  writebackReport(id: string, leaseToken: string, result: Record<string, unknown>) {
    return this.call<any>(`/${encodeURIComponent(id)}/report`, { leaseToken, result }, '/api/internal/writebacks');
  }
}
