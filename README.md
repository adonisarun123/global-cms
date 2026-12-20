# Global CMS

A standalone content platform that manages content for many websites through a
delivery API, SDKs and publishing connectors. The CMS itself runs on **MySQL or
PostgreSQL** (one engine per installation); connected websites keep their own
framework, hosting and database.

Implements the architecture in
[`docs/architecture.md`](docs/architecture.md) (the "External CMS Platform:
MySQL and PostgreSQL Architecture" addendum).

```
editors ──► Strapi 5 admin + platform API ──► CMS database (MySQL | PostgreSQL)
                    │            │
                    │            └─► publication outbox ─► BullMQ/Redis ─► connector worker ─► destinations
                    ▼                                                                    (Next.js, WordPress, signed webhook)
           delivery API (per-site keys) ◄── websites that render CMS content
```

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/cms` | Strapi 5 content core: content model, site registry, delivery API, management API, durable publishing (outbox, generations, leases, reconciliation) |
| `apps/worker` | Persistent Node worker that executes publication jobs through connectors and reports results to the CMS |
| `packages/connectors` | Connector contract plus `webhook`, `nextjs` and `wordpress` adapters |
| `packages/delivery-client` | TypeScript client for websites and webhook signature verification |
| `tests/acceptance` | Product acceptance suite, run against both database profiles |
| `docker-compose.yml` | PostgreSQL 17, MySQL 8.4, Redis 7 (AOF), optional WordPress |

## Quick start

```bash
npm install
npm run infra:up                 # postgres, mysql, redis
npm run build
cp apps/cms/.env.example apps/cms/.env   # set secrets, WORKER_TOKEN, DATABASE_CLIENT
npm run dev:cms                  # http://localhost:1337/admin
WORKER_TOKEN=... npm run dev:worker
```

Choose the CMS storage engine with `DATABASE_CLIENT=postgres` or
`DATABASE_CLIENT=mysql` (plus the matching `DATABASE_*` settings). Changing it
on a live installation does **not** move data; engine migration is a separate,
controlled export/import (see architecture §5.4).

For a local MySQL 8.4 without TLS set `DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL=true`;
use TLS (`DATABASE_SSL=true`) in production.

## Concepts

- **Organization → Site → Destination.** A site is a website registered with the
  platform. A destination is where approved content is pushed (a Next.js
  revalidation endpoint, a WordPress install, a signed webhook).
- **Approval = publish.** Publishing a revision in Strapi approves it for every
  enabled destination of its site. Drafts never leave the platform.
- **Publication (outbox row).** One per content × locale × destination ×
  generation, with its own state: `queued → sending → accepted →
  awaiting_visibility → verified_live`, or `verification_unavailable`,
  `failed`, `superseded`, `withdrawn`, `uncertain`.
- **Delivery link.** Maps a document/locale to its record at one destination and
  holds the generation counter that serializes and supersedes work.

## Delivery API (for websites)

Every site gets a delivery key and a separate preview key:

```bash
curl -X POST localhost:1337/api/platform/sites/<siteDocumentId>/rotate-keys \
  -H "Authorization: Bearer <full-access API token>"
```

| Endpoint | Auth |
| --- | --- |
| `GET /api/delivery/v1/site` | delivery key |
| `GET /api/delivery/v1/pages?locale=&page=&pageSize=` | delivery key |
| `GET /api/delivery/v1/pages/:slug?locale=` | delivery key |
| `GET /api/delivery/v1/articles` · `/articles/:slug` | delivery key |
| `GET /api/delivery/v1/preview/pages/:slug` · `/preview/articles/:slug` | preview key |

Responses use a stable contract (`id`, `type`, `locale`, `revision`, `title`,
`slug`, `body` (Markdown), `excerpt`, `publishedDate`, `seo`, timestamps), never
raw rows. Websites render `<meta name="gcms-revision" content="{revision}">` so
connectors can verify that the expected revision is actually live.

```ts
import { createClient } from '@gcms/delivery-client';
const cms = createClient({ baseUrl: process.env.CMS_URL!, deliveryKey: process.env.CMS_DELIVERY_KEY! });
const page = await cms.getPage('services', { locale: 'en' });
```

## Management API (operators / portal)

Authenticated with a Strapi API token.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/platform/sites/:id/rotate-keys` | Issue new delivery + preview keys (returned once) |
| `GET /api/platform/content/:type/:id/publications` | Per-destination publication status |
| `POST /api/platform/content/:type/:id/sync` | Re-derive desired state for a document |
| `POST /api/platform/publications/:id/retry` | Retry a failed publication (new generation) |
| `GET /api/platform/destinations/:id/capabilities` | What the connector supports, config problems |
| `POST /api/platform/destinations/:id/test` | Connection test; updates destination health |

## Tests

```bash
npm run test:unit                    # connector contract, signing, SSRF guard, WordPress connector
npm run test:acceptance:postgres     # boots CMS + worker + mock website on PostgreSQL
npm run test:acceptance:mysql        # same scenarios on MySQL
```

CI (`.github/workflows/ci.yml`) runs the same suite against both engines.

See [`docs/STATUS.md`](docs/STATUS.md) for what is built, what is verified, and what remains.

## Deploying and operating

- `docs/deployment.md`: Docker images, production compose stack, metrics and alerts.
- `docs/operations.md`: backups, restore, MySQL <-> PostgreSQL migration.
