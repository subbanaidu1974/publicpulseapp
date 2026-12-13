#!/usr/bin/env bash
# Moves the staging app's four civic stores to the MySQL container: audit (S-253), identity, issues and survey (S-256). Run it from anywhere,
# AFTER the cutover copy has been verified (docs/backend/MYSQL_ON_VPS.md). The settings go into staging.env and the certificate authority into
# the app's volume, so an ordinary deploy (docker-compose.staging.yml alone) keeps them. After the first start with them the app
# refuses to start without them; the way back is "cutover back" (docs/backend/MYSQL_ON_VPS.md, "Going back").
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f mysql/secrets/app.env ] || { echo "mysql/secrets/app.env is missing: run mysql/setup.sh first" >&2; exit 1; }
[ -f staging.env ] || { echo "staging.env is missing" >&2; exit 1; }
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"

for name in IDENTITY ISSUES SURVEY AUDIT AUDIT_REDACT; do
  grep -q "^PP_DB_${name}_PASSWORD=" mysql/secrets/app.env || { echo "mysql/secrets/app.env has no PP_DB_${name}_PASSWORD (made by an older setup.sh): copy it from mysql/secrets/users.env" >&2; exit 1; }
done

# every setting the app needs, as NAME=VALUE lines
wanted() {
  echo PP_DB_TLS_CA=/var/lib/pulse/db-ca.pem
  # the record of the switch lives in the volume, so it survives a new container
  echo PP_AUDIT_CUTOVER_MARKER=/var/lib/pulse/audit-cutover.json
  echo PP_AUDIT_STORE=data
  echo PP_DB_AUDIT_URL=mysql://pp_audit_app@mysql:3306/pp_audit
  echo PP_DB_AUDIT_REDACT_URL=mysql://pp_audit_redact@mysql:3306/pp_audit
  for store in IDENTITY ISSUES SURVEY; do
    echo "PP_${store}_STORE=data"
    echo "PP_DB_${store}_URL=mysql://pp_${store,,}_app@mysql:3306/pp_${store,,}"
  done
  cat mysql/secrets/app.env; echo
}
# check all of them before touching anything: a setting that already says something else stops here, with the app still running
while IFS='=' read -r name value; do
  [ -n "$name" ] || continue
  if grep -q "^$name=" staging.env && ! grep -qxF "$name=$value" staging.env; then
    echo "staging.env already has a different $name: fix it by hand, then run this again" >&2; exit 1
  fi
done < <(wanted)

"${DC[@]}" stop app
"${DC[@]}" cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
[ -f staging.env.before-mysql ] || cp -p staging.env staging.env.before-mysql
printf '\n# civic stores on the MySQL container (mysql/switch.sh). Do not remove: the app will not start without them.\n' >> staging.env
while IFS='=' read -r name value; do
  if [ -n "$name" ] && ! grep -q "^$name=" staging.env; then printf '%s=%s\n' "$name" "$value" >> staging.env; fi
done < <(wanted)
"${DC[@]}" up -d --wait app
