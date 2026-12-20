/**
 * Management API for the platform portal and operators. Uses Strapi API tokens
 * (Settings -> API Tokens); a full-access token or a custom token granting these
 * actions is required.
 */
const route = (method: string, path: string, handler: string) => ({
  method,
  path: `/platform${path}`,
  handler: `platform.${handler}`,
  config: { policies: [] as string[] },
});

export default {
  routes: [
    route('GET', '/health', 'health'),
    route('POST', '/data-sources/:id/run', 'runDataSource'),
    route('GET', '/data-sources/:id', 'dataSourceStatus'),
    route('GET', '/data-sources/:id/writebacks', 'writebacks'),
    route('POST', '/data-sources/:id/records/:recordId/resolve', 'resolveWriteback'),
    route('POST', '/sites/:id/rotate-keys', 'rotateKeys'),
    route('GET', '/content/:type/:id/publications', 'publications'),
    route('POST', '/content/:type/:id/sync', 'sync'),
    route('GET', '/content/:type/:id/revisions', 'revisions'),
    route('POST', '/content/:type/:id/rollback', 'rollback'),
    route('POST', '/publications/:id/retry', 'retry'),
    route('GET', '/destinations/:id/capabilities', 'capabilities'),
    route('POST', '/destinations/:id/test', 'testDestination'),
  ],
};
