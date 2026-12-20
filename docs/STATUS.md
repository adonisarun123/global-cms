# Implementation status

Honest record of what exists, what has been verified, and what remains.
"Verified" means exercised by an automated test in this repository that passed
on both database profiles unless stated otherwise.

## Phase 1: Content and database foundation

| Capability | Status | Evidence |
| --- | --- | --- |
| Strapi 5 content core (organizations, sites, destinations, pages, articles, SEO component, i18n) | Built, verified | `apps/cms/src/api/*`, acceptance suite |
| MySQL 8.4 and PostgreSQL 17 profiles from one build | Verified | `npm run test:acceptance:{postgres,mysql}`, 26/26 each (publishing, import, outage drill, review and rollback) |
| Site registry with per-site delivery and preview keys (hashed, rotatable) | Verified | EXT-05, EXT-06, EXT-16 |
| Delivery API with stable contract, draft isolation, locale handling, ETag, bounded caching | Verified | EXT-01/02, EXT-06, EXT-20 |
| Slug normalization and per-site/locale uniqueness | Verified | EXT-20 |
| Durable publication intent (outbox) committed before queue dispatch | Verified | EXT-08, EXT-09 |
| Per-destination states incl. accepted vs verified live | Verified | EXT-10 |
| Generation-based supersession, one lease per link, stale-callback rejection | Verified | EXT-08, EXT-21 |
| Duplicate prevention for repeated publish requests | Verified | EXT-07 |
| Withdrawal with destination confirmation | Verified | EXT-11 |
| Bounded retries with backoff, visible failure, editor retry | Verified | EXT-09 |
| Unsupported operations recorded with explanation | Verified | EXT-19 |
| Secret references: `env:`, `file:`, `vault:` (KV v2), `aws-sm:` (Secrets Manager, SigV4), JSON `#field`; never stored in rows or logged | env verified end to end (EXT-16); Vault and AWS verified against protocol mocks, SigV4 against the AWS test vector | `packages/connectors/src/secrets.test.ts` |
| SSRF guard on destination URLs | Unit-tested | `packages/connectors` tests |
| Admin RBAC conditions scoping editors to their organizations | Verified (content manager list/read/update) | EXT-05 admin test |
| Desired-state repair pass (recovers intents lost between publish and outbox write) | Built, exercised indirectly | scheduler `tick({repair})` |

A real cross-engine defect was found and fixed by running the suite on MySQL:
under REPEATABLE READ, a plain read inside the claim transaction fixed the
snapshot before the row lock was taken, which allowed two workers to claim the
same publication. All decisions now use locking reads.

## Phase 2: First website integrations

| Capability | Status | Evidence |
| --- | --- | --- |
| `@gcms/delivery-client` TypeScript SDK + webhook signature verification | Verified | acceptance EXT-01, e2e |
| Next.js 16 reference site (`examples/nextjs-site`): ISR pages, SEO metadata, revision marker, signed revalidation route, draft-mode preview | Verified on both engines | `tests/e2e/nextjs.test.mjs` (publish → verified live, update → new revision verified, preview, withdrawal → 404) |
| Generic HTTP integration guide (PHP example, webhook contract) | Written | `docs/integration-guide.md` |
| Website hosting and operational databases stay independent | By design | site only holds a delivery key |

## Phase 4: Operational hardening (partial)

| Capability | Status | Evidence |
| --- | --- | --- |
| `GET /api/platform/health`: queue depth, publication states, items needing action, oldest pending age, unhealthy destinations | Verified | acceptance "operational diagnostics" |
| Worker crash, destination outage, obsolete replay, stale callbacks | Verified | EXT-08, EXT-09, EXT-21 |
| Redis outage drill: publish still accepted, intent stays durable, health reports outage, delivery resumes exactly once | Verified (found and fixed a request hang: queue calls are now time-bounded) | `tests/acceptance/outage.test.mjs` |

## Phase 3: Existing CMS publishing (WordPress)

| Capability | Status | Evidence |
| --- | --- | --- |
| WordPress connector: create/update posts and pages via REST + Application Password | Verified against real WordPress 6 (Docker) on both engines | `tests/e2e/wordpress.test.mjs` |
| Markdown → HTML, excerpt, publish date, slug | Verified | same |
| Update targets the same post (no duplicates), crash-safe adoption via marker comment | Verified (real WP + unit test) | e2e + `packages/connectors` tests |
| Concurrent edit in WordPress detected; publication stops for review, edit not overwritten | Verified | same |
| Withdrawal → WordPress trash, confirmed via the public API | Verified | same |
| Foreign post with the same slug is never taken over | Unit-tested | `packages/connectors` tests |
| Cover image uploaded once to the WordPress media library (de-duplicated by content hash), set as featured image with alt text | Verified against real WordPress on both engines | `tests/e2e/wordpress.test.mjs` |
| Not supported (declared in capabilities): SEO-plugin fields, images inside the body, page builders, custom meta, multilingual WordPress | — | `wordpress.capabilities()` |

The WordPress e2e runs in CI against a disposable WordPress on both engines.

## Phase 5: Read-only external database import

| Capability | Status | Evidence |
| --- | --- | --- |
| Data source registry (engine, `env:` secret ref, table/view, id column, field mapping, locale, auto-publish, delete policy) | Built | `apps/cms/src/api/data-source` |
| Import from PostgreSQL and MySQL tables/views with a read-only user inside a READ ONLY transaction, keyset paging | Verified both directions (CMS on Postgres reads MySQL, CMS on MySQL reads Postgres) | EXT-14 |
| Source never altered; the supplied credential is shown to be unable to write | Verified | EXT-14 |
| Stable source-id → CMS document mapping; reruns update in place, unchanged rows skipped by hash | Verified | EXT-15 |
| Rows deleted at the source are unpublished (or kept, per policy) | Verified (unpublish policy) | acceptance "rows deleted" |
| Schema change (renamed/missing mapped column) pauses the import with an actionable message, content untouched | Verified | EXT-12 |
| Identifier validation; unsafe mappings refused before connecting | Verified | acceptance "unsafe mapping" |
| Exact decimals (kept as strings), templates combining columns | Verified | EXT-14 |
| Run trigger and status: `POST /api/platform/data-sources/:id/run`, `GET /api/platform/data-sources/:id` | Verified | same suite |
| Scheduled/recurring imports, incremental (changed-since) reads, CDC | Not built (runs are triggered via API) | — |
| Import into custom content types beyond page/article | Not built | — |

## Phase 6: Controlled write-back

| Capability | Status | Evidence |
| --- | --- | --- |
| Opt-in per data source; only declared CMS-owned fields; only UPDATE of existing rows; separate write credential | Verified | `tests/acceptance/writeback.test.mjs` |
| Durable write-back records, executed by the worker in one transaction as compare-and-set (row locked, owned columns must still hold the last agreed value) | Verified both directions (CMS Postgres → MySQL source, CMS MySQL → Postgres source) | same |
| Field ownership: imports set owned fields only on create; a direct source change is reported as a conflict, never imported over the CMS value | Verified | same |
| Conflict: nothing written on either side; resolution `accept_source` or `overwrite_source` via `POST /api/platform/data-sources/:id/records/:recordId/resolve` | Verified (overwrite path) | same |
| Least privilege shown: write user can update only the owned column, cannot delete | Verified | same |
| Unsafe configurations refused (templates, id column, slug) | Verified | same |

## Migration and restore

| Capability | Status | Evidence |
| --- | --- | --- |
| EXT-17 engine migration MySQL ↔ PostgreSQL (`npm run migrate:engine`), row counts compared per content table | Verified in both directions | `tests/acceptance/migration.test.mjs` |
| Content, locales (incl. non-Latin text), drafts, revisions, publication history, media binaries and delivery keys survive | Verified | same |
| EXT-18 restored installation: publish reaches the site (generation counters continue), rollback works | Verified | same |
| Revision no longer depends on the media host (found by the migration test) | Fixed | `serialize.ts` |
| Backup/restore runbook | Written | `docs/operations.md` |

## Media

| Capability | Status | Evidence |
| --- | --- | --- |
| Cover image on pages and articles; contract carries absolute URL, alt text, size, mime, content hash | Verified | `review.test.mjs` "cover images" |
| Changing only the image changes the revision; rollback restores the earlier image | Verified | same |
| Next.js reference site renders the image and sets Open Graph image | Built (build passes) | `examples/nextjs-site` |
| WordPress featured image | Verified (real WordPress) | `tests/e2e/wordpress.test.mjs` |

## Review, approval and rollback

| Capability | Status | Evidence |
| --- | --- | --- |
| Per-site "require approval" with 1–5 approvals | Verified | `tests/acceptance/review.test.mjs` |
| Approval bound to the exact draft revision; editing afterwards invalidates it | Verified | same |
| Four-eyes: requester cannot approve; one decision per person; dedicated "Approve content" admin permission | Verified | same |
| Publish gate enforced in the real admin publish action (content manager) | Verified | same |
| Revision history of every published version; rollback republishes it as a new delivery generation to all destinations | Verified (Next.js-style destination reached verified live) | same |
| Rollback to a previously approved revision needs no new approval | Verified | same |
| Admin "Publishing" side panel: per-destination state, retry, request review / approve / reject, version list with roll back | Built; checked manually in the browser | `apps/cms/src/admin/components/PublishingPanel.tsx` |
| Admin API (`/gcms/...`) scoped to the user's organizations | Verified | same |

## Deployment and observability

| Capability | Status | Evidence |
| --- | --- | --- |
| Production images for CMS and worker (multi-stage `Dockerfile`, non-root, health checks) | Built; both containers started against local PostgreSQL and Redis and reported healthy (admin 200, metrics, worker queue up) | `Dockerfile` |
| Example production stack (CMS, worker, PostgreSQL or MySQL, Redis with AOF/noeviction) | Written | `deploy/docker-compose.prod.yml`, `deploy/.env.example` |
| CMS Prometheus metrics: publication/approval/write-back/import state, queue, unhealthy destinations, request counts and latency | Verified (token required, disabled by default) | `tests/acceptance/run.test.mjs` |
| Worker health and metrics endpoint (job counts and durations) | Verified | same, plus a direct check |
| Alert rules | Written | `deploy/prometheus/alerts.yml` |
| Deployment guide | Written | `docs/deployment.md` |

## Remaining / not built yet

- Images inside rich text bodies, galleries; WordPress SEO-plugin fields; page-builder formats.
- Shared multi-tenant hosting isolation beyond per-organization admin conditions;
  the recommended baseline is one deployment/database per customer.
- A dedicated admin screen for data sources and write-back conflicts (today: the Data source / Write-back collections in the admin plus the management API).
- Error tracking (Sentry) is documented but not bundled.
- Deployment to a specific cloud account (images and compose stack are ready; see `docs/deployment.md`).
