import { createHmac, timingSafeEqual } from 'node:crypto';

export interface GcmsWebhookPayload {
  event: 'content.publish' | 'content.withdraw';
  idempotencyKey: string;
  generation: number;
  site: { id: string; siteKey: string };
  content: { id: string; contentUid: string; locale: string | null; revision: string | null; data: unknown };
  paths?: string[];
}

/** Verify `x-gcms-signature` (t=<ts>,v1=<hmac>) sent by the platform. */
export function verifyWebhookSignature(secret: string, rawBody: string, header: string | null, toleranceSec = 300): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceSec || !parts.v1) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
