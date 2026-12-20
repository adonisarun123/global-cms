/** Worker-only import API. */
const route = (path: string, handler: string) => ({
  method: 'POST',
  path: `/internal/imports${path}`,
  handler: `internal-publishing.${handler}`,
  config: { auth: false, policies: ['global::worker-token'] },
});

export default {
  routes: [route('/:id/claim', 'importClaim'), route('/:id/batch', 'importBatch'), route('/:id/fail', 'importFail'), route('/:id/complete', 'importComplete')],
};
