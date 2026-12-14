#!/usr/bin/env bash
# Moves the staging app's four civic stores to the MySQL container: audit (S-253), identity, issues and survey (S-256). Run it from anywhere,
# AFTER the cutover copy has been verified (docs/backend/MYSQL_ON_VPS.md). The settings go into staging.env and the certificate authority into
# the app's volume, so an ordinary deploy (docker-compose.staging.yml alone) keeps them. After the first start with them the app
# refuses to start without them; the way back is "cutover back" (docs/backend/MYSQL_ON_VPS.md, "Going back").
#
# The database passwords go into staging.env. Opt-in: SECRET_FILES=1 bash mysql/switch.sh writes each one to a file in the app's volume
# (/var/lib/pulse/db-secrets, readable by the app's user only) and puts <NAME>_FILE lines into staging.env instead, so no password is in the
# container's environment or in "docker inspect". Run that way on an app that already switched, it moves the passwords out of staging.env.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f mysql/secrets/app.env ] || { echo "mysql/secrets/app.env is missing: run mysql/setup.sh first" >&2; exit 1; }
[ -f staging.env ] || { echo "staging.env is missing" >&2; exit 1; }
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
files="${SECRET_FILES:-0}"
[ "$files" = 0 ] || [ "$files" = 1 ] || { echo "SECRET_FILES is 0 or 1" >&2; exit 1; }
SECRET_DIR=/var/lib/pulse/db-secrets
passwords() { grep -E '^PP_DB_[A-Z_]+_PASSWORD=.' mysql/secrets/app.env; }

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
  if [ "$files" = 1 ]; then
    passwords | while IFS='=' read -r n _; do echo "${n}_FILE=$SECRET_DIR/$n"; done
  else
    cat mysql/secrets/app.env; echo
  fi
}
# check all of them before touching anything: a setting that already says something else stops here, with the app still running
while IFS='=' read -r name value; do
  [ -n "$name" ] || continue
  if grep -q "^$name=" staging.env && ! grep -qxF "$name=$value" staging.env; then
    echo "staging.env already has a different $name: fix it by hand, then run this again" >&2; exit 1
  fi
done < <(wanted)
# the app refuses a password given both ways
while IFS='=' read -r name value; do
  if [ "$files" = 0 ] && grep -q "^${name}_FILE=." staging.env; then
    echo "staging.env reads $name from a file (${name}_FILE): run this with SECRET_FILES=1, or remove that line by hand" >&2; exit 1
  fi
  if [ "$files" = 1 ] && grep -q "^$name=" staging.env && ! grep -qxF "$name=$value" staging.env; then
    echo "staging.env has a $name that differs from mysql/secrets/app.env: fix it by hand, then run this again" >&2; exit 1
  fi
done < <(passwords)

"${DC[@]}" stop app
"${DC[@]}" cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
[ -f staging.env.before-mysql ] || cp -p staging.env staging.env.before-mysql
if [ "$files" = 1 ]; then
  # each password goes to the container on standard input, never on a command line
  while IFS='=' read -r name value; do
    printf '%s' "$value" | "${DC[@]}" run --rm -T --no-deps --user root --entrypoint sh app -c \
      'umask 077; d=/var/lib/pulse/db-secrets; mkdir -p "$d" && cat >"$d/$1.new" && chown node:node "$d" "$d/$1.new" && chmod 400 "$d/$1.new" && mv -f "$d/$1.new" "$d/$1"' sh "$name"
  done < <(passwords)
  # only now that every file is written do the passwords leave staging.env
  while IFS='=' read -r name _; do sed -i "/^$name=/d" staging.env; done < <(passwords)
fi
printf '\n# civic stores on the MySQL container (mysql/switch.sh). Do not remove: the app will not start without them.\n' >> staging.env
while IFS='=' read -r name value; do
  if [ -n "$name" ] && ! grep -q "^$name=" staging.env; then printf '%s=%s\n' "$name" "$value" >> staging.env; fi
done < <(wanted)
"${DC[@]}" up -d --wait app
