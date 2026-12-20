# Connecting a website

A website keeps its own framework, hosting and database. It connects to the
platform in one of these ways (architecture §6):

| Mode | When | What the site implements |
| --- | --- | --- |
| A. Headless delivery | New or custom sites, Next.js, PHP, static builds | Read the delivery API; optionally receive signed revalidation events |
| B. Publish into an existing CMS | WordPress | Nothing: the `wordpress` connector writes through the WordPress REST API |
| Signed webhook | Anything with an HTTP endpoint | Receive the approved snapshot and render/store it |

## 1. Register the site

1. In the admin, create an **Organization** and a **Site** (`siteKey`, `baseUrl`, `defaultLocale`).
2. Issue keys (returned once, store them in the website's secret settings):

```bash
curl -X POST "$CMS_URL/api/platform/sites/$SITE_ID/rotate-keys" -H "Authorization: Bearer $PLATFORM_TOKEN"
```

The **delivery key** reads approved, published content of that site only. The
**preview key** reads drafts and must only be used server-side for editors.
Neither key works for another site, and neither grants management access.

## 2. Read content (any language)

```bash
curl -H "Authorization: Bearer $CMS_DELIVERY_KEY" "$CMS_URL/api/delivery/v1/pages/services?locale=en"
```

```json
{
  "data": {
    "id": "k7x...", "type": "page", "locale": "en", "revision": "3f1c...",
    "title": "Services", "slug": "services", "body": "# Markdown…",
    "seo": { "metaTitle": "…", "metaDescription": "…", "canonicalUrl": null, "noIndex": false },
    "site": { "id": "…", "siteKey": "clinic-site" },
    "publishedAt": "2026-12-20T04:10:00.000Z", "updatedAt": "…"
  },
  "meta": { "preview": false }
}
```

- Every field is always present; absent values are `null`.
- `id` is the stable platform id (same across locales). Do not depend on database ids.
- Timestamps are ISO-8601 UTC instants.
- `ETag` is the revision; send `If-None-Match` to get `304`.
- Responses allow shared caching for at most 60 s (`s-maxage=60`) so withdrawn
  content cannot linger indefinitely in a CDN.

PHP example:

```php
$ctx = stream_context_create(['http' => ['header' => 'Authorization: Bearer ' . getenv('CMS_DELIVERY_KEY')]]);
$res = json_decode(file_get_contents(getenv('CMS_URL') . '/api/delivery/v1/pages/services', false, $ctx), true);
$page = $res['data'];
echo '<meta name="gcms-revision" content="' . htmlspecialchars($page['revision']) . '">';
```

TypeScript: use `@gcms/delivery-client` (see `examples/nextjs-site`).

## 3. Let the platform verify visibility

Render the revision of the content shown on each page:

```html
<meta name="gcms-revision" content="{revision}">
```

Without it, publications stop at **accepted** / **verification unavailable**,
because a cache-invalidation acknowledgement is not proof that the page is fresh.

## 4. Receive publication events (optional, recommended)

Add a destination for the site:

| Field | Value |
| --- | --- |
| connector | `nextjs` (revalidation + route mapping) or `webhook` (full snapshot) |
| config (nextjs) | `{ "revalidateUrl": "https://site/api/gcms/revalidate", "routes": { "api::page.page": "/{slug}", "api::article.article": "/blog/{slug}" } }` |
| config (webhook) | `{ "url": "https://site/hooks/gcms", "verifyUrlTemplate": "{baseUrl}/{slug}" }` |
| secretRef | `env:SITE_X_SIGNING_SECRET` (resolved by the worker; the value is never stored in the CMS database) |
| enabled | `true` after a successful `POST /api/platform/destinations/:id/test` |

Set a route to an empty string to stop sending that content type; the
platform then records an explicit "unsupported" outcome instead of a false
success.

Each request is `POST` JSON with headers:

- `x-gcms-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">` — verify it and reject timestamps older than 5 minutes
- `idempotency-key` — the same logical operation always carries the same key; process it once
- `x-gcms-generation` — monotonically increasing per content × destination

```json
{
  "event": "content.publish",
  "idempotencyKey": "org:site:dest:api::page.page:doc:en:g3",
  "generation": 3,
  "site": { "id": "…", "siteKey": "clinic-site" },
  "content": { "id": "doc", "contentUid": "api::page.page", "locale": "en", "revision": "…", "data": { "...": "approved snapshot" } },
  "paths": ["/services"]
}
```

`content.withdraw` carries `data: null`. Respond `2xx` only after the change is
applied. `5xx`, `408` and `429` are retried with backoff; other `4xx` stop the
publication and show the error to editors.

Delivery is at-least-once. Ignore an event whose generation is lower than the
last one you applied for the same content and locale.

## 5. Preview

Use the preview key from a server-side preview route that is protected by its
own secret (see `examples/nextjs-site/app/api/preview/route.ts`). Never expose
the preview key to the browser.

## WordPress (mode B)

Create a WordPress user with the Editor role and an **Application Password**,
then a destination:

```json
{ "connector": "wordpress", "secretRef": "env:WP_CLINIC_APP_PASSWORD",
  "config": { "baseUrl": "https://wp.example", "username": "gcms-bot",
              "postTypes": { "api::article.article": "posts", "api::page.page": "pages" },
              "conflictPolicy": "fail" } }
```

Supported: title, slug, body (Markdown → HTML), excerpt, publish date,
withdrawal (moves to WordPress trash). Not supported: SEO-plugin fields, media,
page-builder layouts, custom meta. If someone edits a platform-managed post in
WordPress, the next publication stops with a conflict for review instead of
overwriting it. An existing WordPress post with the same slug that the platform
did not create is never taken over silently.


## Importing from an existing MySQL/PostgreSQL database (mode C)

The platform can read an existing table or view (for example a service or
product catalogue) and keep CMS pages in step with it. It never writes to that
database.

1. Create a read-only database user with `SELECT` on the table or view only.
2. Put its connection URL in the worker's environment, e.g.
   `SERVICES_DB_URL=postgres://ro_user:pass@db.example:5432/catalogue`
   (`mysql://...` for MySQL).
3. In the admin, create a **Data source**: engine, `secretRef: env:SERVICES_DB_URL`,
   table/view name, id column, target type (page or article), locale and a
   field mapping, for example:

   ```json
   {
     "title": "name",
     "slug": "name",
     "body": { "template": "## {name}\n\n{description}\n\nPrice: {price}" },
     "seo.metaDescription": "description"
   }
   ```
4. Trigger a run with a Strapi API token:
   `POST /api/platform/data-sources/<documentId>/run`, then read
   `GET /api/platform/data-sources/<documentId>` for `runState`,
   `lastRunStats` and `lastRunMessage`.

Rerunning is safe: each source row maps to one CMS document by its id, unchanged
rows are skipped, changed rows update the same document. Rows that disappear are
unpublished (`deletePolicy: unpublish`) or left alone (`keep`). If a mapped
column is renamed or dropped, the run stops in `paused_schema_change` and
explains which column is missing and which columns exist; nothing is changed
until the mapping is fixed.
