import type { Connector, ConnectorCapabilities, DeliveryResult, VerifyResult } from './contract';
import { ConnectorError } from './contract';
import { fillTemplate, assertAllowedUrl } from './http';
import { buildPayload, postSigned, templateVars } from './webhook';
import { checkRevisionAtUrl } from './visibility';

/**
 * Next.js headless destination (connection mode A). The website reads content
 * from the delivery API; this connector tells it which routes to revalidate and
 * then verifies that the expected revision is actually rendered.
 *
 * config: {
 *   revalidateUrl: "https://site.example/api/gcms/revalidate",
 *   routes: { "api::page.page": "/{slug}", "api::article.article": "/blog/{slug}" }
 * }
 * secret: HMAC signing secret shared with the website.
 */
const DEFAULT_ROUTES: Record<string, string> = {
  'api::page.page': '/{slug}',
  'api::article.article': '/blog/{slug}',
};

function routesOf(config: any): Record<string, string> {
  const merged: Record<string, string | null> = { ...DEFAULT_ROUTES, ...(config?.routes ?? {}) };
  // A falsy route disables a content type for this destination.
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => !!v)) as Record<string, string>;
}

function routeFor(config: any, uid: string): string | null {
  return routesOf(config)[uid] ?? null;
}

export const nextjsConnector: Connector = {
  type: 'nextjs',
  capabilities(config): ConnectorCapabilities {
    const routes = routesOf(config);
    return {
      connector: 'nextjs',
      version: '1.0.0',
      operations: ['publish', 'withdraw'],
      contentTypes: Object.keys(routes),
      fields: { supported: ['title', 'slug', 'body', 'excerpt', 'publishedDate', 'seo'], unsupported: [] },
      locales: true,
      media: false,
      preview: true,
      verification: 'full',
      conflictDetection: false,
      authentication: 'HMAC-SHA256 signed revalidation request',
      timeoutMs: 15000,
      maxPayloadBytes: 1_000_000,
      notes: [
        'revalidatePath marks a route stale; the next visit regenerates it. Acceptance is therefore reported as "awaiting visibility" until the rendered page shows the expected gcms-revision.',
      ],
    };
  },
  validateConfig(config) {
    const errs: string[] = [];
    if (!config?.revalidateUrl) errs.push('config.revalidateUrl is required');
    else {
      try {
        assertAllowedUrl(config.revalidateUrl);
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
    return { ok: true, message: 'Configuration valid.' };
  },
  async deliver(ctx): Promise<DeliveryResult> {
    const route = routeFor(ctx.destination.config, ctx.contentUid);
    if (!route) throw new ConnectorError(`No route mapping for ${ctx.contentUid}`, 'unsupported');
    const vars = templateVars(ctx);
    const path = ctx.snapshot ? fillTemplate(route, vars) : ctx.link.externalId;
    if (!path) throw new ConnectorError('Cannot determine the route to revalidate for this withdrawal', 'permanent');
    await postSigned(ctx.destination.config.revalidateUrl, ctx, buildPayload(ctx, { paths: [path] }), 15000);
    const externalUrl = ctx.site.baseUrl ? `${vars.baseUrl}${path}` : null;
    return { outcome: 'accepted', visibility: externalUrl ? 'awaiting' : 'unavailable', externalUrl, externalId: path };
  },
  async verify(ctx): Promise<VerifyResult> {
    const route = routeFor(ctx.destination.config, ctx.contentUid);
    if (!route || !ctx.site.baseUrl) return { state: 'unavailable', detail: 'Site baseUrl or route mapping missing' };
    const vars = templateVars(ctx);
    // For withdrawals the snapshot is null; fall back to the path recorded at publish time.
    const path = ctx.snapshot ? fillTemplate(route, vars) : ctx.link.externalId;
    if (!path) return { state: 'unavailable', detail: 'Route for withdrawn content is unknown' };
    return checkRevisionAtUrl(`${vars.baseUrl}${path}`, ctx.revision, ctx.operation);
  },
};
