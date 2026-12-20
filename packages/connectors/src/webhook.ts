import type { Connector, ConnectorCapabilities, DeliveryContext, DeliveryResult, VerifyResult } from './contract';
import { ConnectorError } from './contract';
import { http, expectOk, fillTemplate, assertAllowedUrl } from './http';
import { signPayload } from './signing';
import { checkRevisionAtUrl } from './visibility';

/**
 * Generic signed-webhook connector. The destination receives the approved
 * snapshot (or a withdrawal) and is responsible for rendering it.
 *
 * config: { url: string, verifyUrlTemplate?: string, contentTypes?: string[] }
 * secret: HMAC signing secret.
 */
export function buildPayload(ctx: DeliveryContext, extra: Record<string, unknown> = {}) {
  return {
    event: ctx.operation === 'publish' ? 'content.publish' : 'content.withdraw',
    idempotencyKey: ctx.idempotencyKey,
    generation: ctx.generation,
    site: { id: ctx.site.documentId, siteKey: ctx.site.siteKey },
    content: {
      id: ctx.contentDocumentId,
      contentUid: ctx.contentUid,
      locale: ctx.locale,
      revision: ctx.revision,
      data: ctx.operation === 'publish' ? ctx.snapshot : null,
    },
    ...extra,
  };
}

export async function postSigned(url: string, ctx: DeliveryContext, payload: unknown, timeoutMs: number) {
  if (!ctx.secret) throw new ConnectorError('Destination secret is not configured or could not be resolved', 'permanent');
  const body = JSON.stringify(payload);
  const res = await http(url, {
    method: 'POST',
    timeoutMs,
    body,
    headers: {
      'content-type': 'application/json',
      'idempotency-key': ctx.idempotencyKey,
      'x-gcms-signature': signPayload(ctx.secret, body),
      'x-gcms-generation': String(ctx.generation),
    },
  });
  await expectOk(res, 'Webhook delivery');
  return res;
}

export function templateVars(ctx: DeliveryContext) {
  return {
    baseUrl: (ctx.site.baseUrl ?? '').replace(/\/$/, ''),
    slug: ctx.snapshot?.slug ?? null,
    locale: ctx.locale,
    id: ctx.contentDocumentId,
    type: ctx.contentUid.split('.').pop() ?? '',
  };
}

export const webhookConnector: Connector = {
  type: 'webhook',
  capabilities(config): ConnectorCapabilities {
    return {
      connector: 'webhook',
      version: '1.0.0',
      operations: ['publish', 'withdraw'],
      contentTypes: Array.isArray(config?.contentTypes) && config.contentTypes.length ? config.contentTypes : '*',
      fields: { supported: ['title', 'slug', 'body', 'excerpt', 'publishedDate', 'seo'], unsupported: [] },
      locales: true,
      media: false,
      preview: false,
      verification: config?.verifyUrlTemplate ? 'full' : 'configurable',
      conflictDetection: false,
      authentication: 'HMAC-SHA256 signed request (x-gcms-signature)',
      timeoutMs: 15000,
      maxPayloadBytes: 1_000_000,
      notes: ['The receiver must render the delivered snapshot.', 'Visibility is verified only when verifyUrlTemplate is set and the page emits a gcms-revision meta tag.'],
    };
  },
  validateConfig(config) {
    const errs: string[] = [];
    if (!config?.url) errs.push('config.url is required');
    else {
      try {
        assertAllowedUrl(config.url);
      } catch (e: any) {
        errs.push(e.message);
      }
    }
    return errs;
  },
  async testConnection(config, secret) {
    const errs = this.validateConfig(config);
    if (errs.length) return { ok: false, message: errs.join('; ') };
    if (!secret) return { ok: false, message: 'Signing secret could not be resolved' };
    return { ok: true, message: 'Configuration valid. A signed delivery is required to confirm the receiver.' };
  },
  async deliver(ctx): Promise<DeliveryResult> {
    await postSigned(ctx.destination.config.url, ctx, buildPayload(ctx), 15000);
    const verifiable = !!ctx.destination.config.verifyUrlTemplate;
    return { outcome: 'accepted', visibility: verifiable ? 'awaiting' : 'unavailable', externalUrl: verifiable ? fillTemplate(ctx.destination.config.verifyUrlTemplate, templateVars(ctx)) : null };
  },
  async verify(ctx): Promise<VerifyResult> {
    const tpl = ctx.destination.config.verifyUrlTemplate;
    if (!tpl) return { state: 'unavailable', detail: 'No verifyUrlTemplate configured' };
    return checkRevisionAtUrl(fillTemplate(tpl, templateVars(ctx)), ctx.revision, ctx.operation);
  },
};
