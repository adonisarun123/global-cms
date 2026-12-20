/**
 * Public delivery API (architecture §3.4). Authenticated by a per-site delivery
 * key; the preview routes require the separate per-site preview key. Neither key
 * grants management access, and neither is valid for any other site.
 */
const route = (method: string, path: string, handler: string) => ({
  method,
  path: `/delivery/v1${path}`,
  handler: `delivery.${handler}`,
  config: { auth: false, policies: [] as string[] },
});

export default {
  routes: [
    route('GET', '/site', 'site'),
    route('GET', '/pages', 'listPages'),
    route('GET', '/pages/:slug', 'getPage'),
    route('GET', '/articles', 'listArticles'),
    route('GET', '/articles/:slug', 'getArticle'),
    route('GET', '/preview/pages/:slug', 'previewPage'),
    route('GET', '/preview/articles/:slug', 'previewArticle'),
  ],
};
