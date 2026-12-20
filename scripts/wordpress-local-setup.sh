#!/usr/bin/env bash
# Provision the local WordPress (docker compose --profile wordpress) for connector
# testing: install core, enable pretty permalinks, create an editor bot user and
# an Application Password. Writes credentials to .wordpress.local.env (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."
NET=$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' global-cms-wordpress-1)
WP="docker run --rm --user 33:33 --network $NET --volumes-from global-cms-wordpress-1 -e WORDPRESS_DB_HOST=wordpress-db -e WORDPRESS_DB_USER=wp -e WORDPRESS_DB_PASSWORD=wp -e WORDPRESS_DB_NAME=wordpress wordpress:cli"
ADMIN_PASS=$(openssl rand -hex 12)
if ! $WP wp core is-installed >/dev/null 2>&1; then
  $WP wp core install --url=http://127.0.0.1:8080 --title="GCMS Test WP" --admin_user=admin --admin_password="$ADMIN_PASS" --admin_email=admin@example.test --skip-email
fi
$WP wp rewrite structure '/%postname%/' --hard >/dev/null
$WP wp user get gcms-bot >/dev/null 2>&1 || $WP wp user create gcms-bot bot@example.test --role=editor --user_pass="$(openssl rand -hex 12)" >/dev/null
APP_PASS=$($WP wp user application-password create gcms-bot "gcms-$(date +%s)" --porcelain)
cat > .wordpress.local.env <<ENV
WP_URL=http://127.0.0.1:8080
WP_USER=gcms-bot
WP_APP_PASSWORD=$APP_PASS
ENV
echo "WordPress ready at http://127.0.0.1:8080 (credentials in .wordpress.local.env)"
