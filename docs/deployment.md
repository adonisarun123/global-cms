# Deployment

Global CMS runs as two processes plus two stateful services:

| Component | Image / service | Scales | State |
| --- | --- | --- | --- |
| CMS (Strapi admin, delivery API, management API, scheduler) | `Dockerfile` target `cms` | Horizontally behind a load balancer (scheduler ticks are safe to run on every replica: work is claimed with row locks and leases) | None in the container; media in `public/uploads` (mount a volume or configure an object-storage upload provider) |
| Connector worker | `Dockerfile` target `worker` | Horizontally (`--scale worker=N`) | None |
| Database | PostgreSQL 17 **or** MySQL 8.4 (one per installation) | Managed service recommended | All content and publishing state |
| Redis 7 | AOF on, `maxmemory-policy noeviction` | Single instance or managed | Queue only; rebuilt from the database after a loss |

## Single host with Docker Compose

```bash
cp deploy/.env.example deploy/.env          # fill in every secret
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.prod.yml exec cms \
  node /app/node_modules/@strapi/strapi/bin/strapi.js admin:create-user \
  --email you@example.com --firstname Admin --lastname User
```

Put a TLS proxy in front of `cms:1337` and set `PUBLIC_URL` and `GCMS_MEDIA_BASE_URL`
to the public HTTPS address. Do not expose the database, Redis or the worker port.

## Managed platforms

Any container platform works (Render, Fly.io, ECS, Kubernetes, Cloud Run for the CMS):

- Build each image with `docker build --target cms|worker .`.
- CMS: HTTP service on port 1337, health check `GET /_health` (204).
- Worker: background service, health check `GET :9464/healthz` (200 when the queue is connected).
- Provide the variables from `deploy/.env.example`; `CMS_URL` for the worker is the CMS's
  private address.
- Use a managed PostgreSQL or MySQL and a managed Redis with persistence and `noeviction`.

The Next.js reference site (`examples/nextjs-site`) deploys to Vercel or any Node host
with `GCMS_URL`, `GCMS_DELIVERY_KEY` and `GCMS_WEBHOOK_SECRET` set.

## Observability

- **Metrics:** CMS `GET /metrics` (Prometheus text format) with
  `Authorization: Bearer $GCMS_METRICS_TOKEN`; disabled (404) when the token is not
  set. Publication, approval, write-back and import state gauges are read from the
  database, so every replica reports the same values; request counters and latency
  histograms are per process. Worker `GET :9464/metrics` reports job counts and
  durations by job and outcome (token `WORKER_METRICS_TOKEN`, optional).
- **Alerts:** `deploy/prometheus/alerts.yml` has rules for queue down, no worker,
  stuck or failed publications, unhealthy destinations, write-back conflicts,
  failed imports and delivery API errors and latency.
- **Logs:** the worker logs one JSON object per line; the CMS uses Strapi's logger.
  Ship container stdout to your log platform.
- **Diagnostics for people:** `GET /api/platform/health` (management token) and the
  Publishing panel in the admin edit view.
- **Error tracking:** not bundled. Sentry or similar can be added with the official
  Strapi Sentry plugin and `@sentry/node` in the worker; both read their DSN from the
  environment.

## Backups and migration

See `docs/operations.md`.
