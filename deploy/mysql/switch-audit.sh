#!/usr/bin/env bash
# Moves ONLY the audit log of the staging app to MySQL (PP_AUDIT_STORE=data, S-253). Run it from anywhere, AFTER the cutover copy has been
# verified (docs/backend/MYSQL_ON_VPS.md). The settings go into staging.env and the certificate authority into the app's volume, so an ordinary
# deploy (docker-compose.staging.yml alone) keeps them. One way: after the first start with it the app refuses to start without it.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f mysql/secrets/app.env ] || { echo "mysql/secrets/app.env is missing: run mysql/setup.sh first" >&2; exit 1; }
[ -f staging.env ] || { echo "staging.env is missing" >&2; exit 1; }
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"

"${DC[@]}" stop app
"${DC[@]}" cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
if grep -q '^PP_AUDIT_STORE=' staging.env; then echo "staging.env already has PP_AUDIT_STORE: left as it is"
else
  cp -p staging.env "staging.env.before-mysql"
  { printf '\n# audit log on the MySQL container (mysql/switch-audit.sh). Do not remove: the app will not start without it.\n'
    echo "PP_AUDIT_STORE=data"
    echo "PP_DB_TLS_CA=/var/lib/pulse/db-ca.pem"
    echo "PP_DB_AUDIT_URL=mysql://pp_audit_app@mysql:3306/pp_audit"
    echo "PP_DB_AUDIT_REDACT_URL=mysql://pp_audit_redact@mysql:3306/pp_audit"
    cat mysql/secrets/app.env
  } >> staging.env
fi
"${DC[@]}" up -d --wait app
