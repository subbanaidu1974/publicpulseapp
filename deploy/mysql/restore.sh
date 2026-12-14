#!/usr/bin/env bash
# Loads a dump of mysql/dump.sh into an EMPTY server initialised by mysql/setup.sh (S-273), and says how long it took.
#   bash mysql/restore.sh <pp-...sql.gz.enc>
# Refuses when a People Pulse table already exists, and loads nothing from a file that cannot be decrypted to its end. A dump holds no users
# and no grants: run the db-users job afterwards (docs/RUNBOOK.md). Run from anywhere. DC, DB_SERVICE as in mysql/dump.sh and rotate-password.sh.
set -euo pipefail
here=$(pwd)
cd "$(dirname "$0")/.."
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
SERVICE="${DB_SERVICE:-mysql}"
die() { echo "mysql restore: $*" >&2; exit 1; }
[ $# -eq 1 ] || die "usage: restore.sh <dump file>"
case $1 in /* | [A-Za-z]:*) FILE=$1 ;; *) FILE=$here/$1 ;; esac
[ -r "$FILE" ] || die "cannot read $FILE"
[ -s mysql/secrets/backup.key ] || die "mysql/secrets/backup.key is missing: it must be the key the dump was made with"
client() { "${DC[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot "$@"' sh "$@"; }
plain() { openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "$FILE" | gunzip; }

tables=$(client -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema LIKE 'pp\\_%'" | tr -d '\r')
[ "$tables" = 0 ] || die "the server already holds $tables People Pulse tables: restore into an empty one"
start=$(date +%s)
plain | tail -n 5 | grep '^-- Dump completed' >/dev/null || die "the file cannot be read back, or the dump in it is cut short"
plain | client
echo "mysql restore: loaded in $(($(date +%s) - start)) s. Now: the db-users job, then start the app, then check /readyz."
