/** Worker-only API. Not reachable with site keys or API tokens. */
const route = (method: string, path: string, handler: string) => ({
  method,
  path: `/internal/publishing${path}`,
  handler: `internal-publishing.${handler}`,
  config: { auth: false, policies: ['global::worker-token'] },
});

export default {
  routes: [
    route('POST', '/publications/:id/claim', 'claim'),
    route('POST', '/publications/:id/report', 'report'),
    route('POST', '/tick', 'tick'),
  ],
};
