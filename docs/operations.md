# Operations

## Backups

Two layers, both needed:

1. **Native database backups** of the CMS database (PostgreSQL `pg_dump` /
   point-in-time recovery, or MySQL `mysqldump --single-transaction` / binlog
   recovery). Fastest restore onto the *same* engine.
2. **Engine-neutral archive** with Strapi data transfer, which also carries
   media binaries and configuration:

   ```bash
   cd apps/cms && npx strapi export --no-encrypt -f /backups/gcms-$(date +%F)
   ```
   Use `--key` (encryption) for archives stored off-host. Keep the media storage
   (local `public/uploads` or the object store) in the same backup schedule.

Redis holds no state that cannot be rebuilt: publication intents live in the
CMS database and the scheduler re-dispatches them after a Redis loss (drilled in
`tests/acceptance/outage.test.mjs`).

## Full restore (EXT-18)

1. Provision an empty database of either engine and the same `APP_KEYS`,
   `ENCRYPTION_KEY`, `API_TOKEN_SALT`, `ADMIN_JWT_SECRET`, `TRANSFER_TOKEN_SALT`.
2. `npx strapi import -f /backups/gcms-YYYY-MM-DD.tar.gz --force`
3. Create an admin (`npx strapi admin:create-user`) and new API tokens; admin
   users and API tokens are deliberately not part of the archive.
4. Start CMS and worker. Site delivery keys keep working (stored hashed);
   publication history, revisions, approvals, data sources and drafts are
   preserved, and new publishes continue the generation counters.

## Engine migration MySQL <-> PostgreSQL (EXT-17)

```bash
npm run migrate:engine -- --source-env source.env --target-env target.env
```

Each env file contains the `DATABASE_*` settings and the secrets above for one
installation. The script exports from the source, imports into the target and
compares row counts on every content table; it exits non-zero on any mismatch.
Switch traffic only after it reports "Migration verified". Revisions are
content-addressed and do not include the media host, so destinations see no
spurious changes after the move.

Both directions are exercised in CI (`tests/acceptance/migration.test.mjs`).
