#!/usr/bin/env bash
# Creates the certificate, the passwords and the first-start SQL for the MySQL container (deploy/docker-compose.mysql.staging.yml).
#   bash mysql/setup.sh            run from the deploy folder; writes mysql/secrets/ and prints no secret
# It never overwrites: once mysql/secrets/ exists it does nothing, because the database was initialised with those passwords.
set -euo pipefail
cd "$(dirname "$0")"
OUT=secrets
[ -e "$OUT" ] && { echo "$OUT/ already exists: nothing changed"; exit 0; }
command -v openssl >/dev/null || { echo "openssl is not available" >&2; exit 1; }
umask 077
TMP="$OUT.tmp"; rm -rf "$TMP"; mkdir -p "$TMP/ca" "$TMP/certs" "$TMP/init"
pw() { openssl rand -hex 24; }

( cd "$TMP"
  export MSYS_NO_PATHCONV=1
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca/ca.key -out certs/ca.pem -days 825 -subj "/CN=people-pulse-db-ca" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout certs/server.key -out server.csr -subj "/CN=mysql" 2>/dev/null
  printf 'subjectAltName=DNS:mysql\n' > san.ext
  openssl x509 -req -in server.csr -CA certs/ca.pem -CAkey ca/ca.key -CAcreateserial -CAserial ca/ca.srl -out certs/server.pem -days 825 -extfile san.ext 2>/dev/null
  rm server.csr san.ext )

ROOT=$(pw); MIGRATE=$(pw)
{ echo "MYSQL_ROOT_PASSWORD=$ROOT"; } > "$TMP/root.env"
{ echo "PP_SETUP_PASSWORD=$ROOT"
  for s in IDENTITY ISSUES SURVEY AUDIT; do echo "PP_MIGRATE_${s}_PASSWORD=$MIGRATE"; done
} > "$TMP/jobs.env"
A=$(pw); R=$(pw)
{ echo "PP_DB_IDENTITY_PASSWORD=$(pw)"; echo "PP_DB_ISSUES_PASSWORD=$(pw)"; echo "PP_DB_SURVEY_PASSWORD=$(pw)"
  echo "PP_DB_AUDIT_PASSWORD=$A"; echo "PP_DB_AUDIT_VERIFY_PASSWORD=$(pw)"; echo "PP_DB_AUDIT_REDACT_PASSWORD=$R"; } > "$TMP/users.env"
{ echo "PP_DB_AUDIT_PASSWORD=$A"; echo "PP_DB_AUDIT_REDACT_PASSWORD=$R"; } > "$TMP/app.env"
# the cutover copies with the migration user (it needs TRIGGER), under the store variables the tool reads
{ for s in IDENTITY ISSUES SURVEY AUDIT; do echo "PP_DB_${s}_PASSWORD=$MIGRATE"; done; } > "$TMP/cutover.env"
pw > "$TMP/backup.key"

{ for s in identity issues survey audit; do echo "CREATE DATABASE pp_$s;"; done
  echo "CREATE USER 'pp_migrate'@'%' IDENTIFIED BY '$MIGRATE' REQUIRE SSL;"
  for s in identity issues survey audit; do echo "GRANT ALL PRIVILEGES ON \`pp\\_$s\`.* TO 'pp_migrate'@'%';"; done
} > "$TMP/init/init.sql"

# the container reads these as its own users; the parent folder stays closed to other accounts on the server
chmod 755 "$TMP/certs" "$TMP/init"
chmod 644 "$TMP/certs/ca.pem" "$TMP/certs/server.pem" "$TMP/certs/server.key" "$TMP/init/init.sql"
[ "$(id -u)" = 0 ] && { chown 999:999 "$TMP/certs/server.key" "$TMP/init/init.sql"; chmod 600 "$TMP/certs/server.key" "$TMP/init/init.sql"; }
chmod 700 "$TMP"
mv "$TMP" "$OUT"
echo "created $OUT/ (certificate for host \"mysql\", passwords, first-start SQL). Keep it: the database cannot be opened without it."
