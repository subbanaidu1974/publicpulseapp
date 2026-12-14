#!/usr/bin/env bash
# Encrypted dump of the MySQL databases, run from the deploy folder:  bash mysql/dump.sh [output-folder]
# One dump, no rotation and no status: mysql/backup-run.sh adds those and is what the daily timer runs.
# A trigger whose stored body ends in ";" is written by mysqldump as "...; */;;", which does not load; the sed takes that ";" out.
# The triggers are defined by pp_migrate: restore into a server initialised by mysql/setup.sh, which creates that user.
# Restore into an EMPTY server:  openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in <file> | gunzip | mysql ...
# The dump starts with the id of the server and records where its binary log stood (mysqldump --source-data=2), so that mysql/pitr.sh can
# replay the logs shipped by mysql/binlog-ship.sh from exactly there. Recording the position takes a global read lock for a moment at the
# start. On a server with binary logging off it is left out, and the dump cannot be rolled forward.
# This writes to this server only. Copy the file AND a copy of mysql/secrets/backup.key somewhere else, or losing the server loses both.
# DUMP_SERVICE (default mysql) and DUMP_DATABASES (default the four stores) are for a set-up where a store is on another database server
# (audit or identity on its own instance, a promoted replica): dump each server on its own, into its own folder. A database that is empty
# on the server dumped here makes an empty "backup", so name only the ones that server really holds.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-mysql/dumps}"; mkdir -p "$OUT"; chmod 700 "$OUT"
FILE="$OUT/pp-$(date -u +%Y%m%dT%H%M%SZ).sql.gz.enc"
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
umask 077
read -r -a DATABASES <<<"${DUMP_DATABASES:-pp_identity pp_issues pp_survey pp_audit}"
"${DC[@]}" exec -T "${DUMP_SERVICE:-mysql}" sh -c 'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; printf -- "-- PP-SERVER-UUID "; mysql -uroot -N -e "SELECT @@server_uuid" || exit 1; bin=$(mysql -uroot -N -e "SELECT @@log_bin") || exit 1; pos=; [ "$bin" != 1 ] || pos=--source-data=2; exec mysqldump -uroot --single-transaction $pos --routines --triggers --databases "$@"' sh "${DATABASES[@]}" \
  | sed 's|;\( *\*/;;\)$|\1|' \
  | gzip | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:mysql/secrets/backup.key -out "$FILE.partial"
mv "$FILE.partial" "$FILE"
echo "$FILE"
