#!/usr/bin/env bash
# Takes MySQL's binary logs off the database server every few minutes (S-273, target D6: lose at most 5 minutes), so that mysql/pitr.sh can
# replay what happened after the last dump. Run from anywhere; mysql/systemd/pp-mysql-binlog.timer runs it every 4 minutes.
#   bash mysql/binlog-ship.sh          close the current log if it holds anything, encrypt every new log and give it to the copy hook
#   bash mysql/binlog-ship.sh check    exit 1 when the last run failed or the last complete one is older than BINLOG_MAX_AGE_MINUTES
# Settings (environment; the service reads /etc/people-pulse-backup.env):
#   BINLOG_DIR               where the encrypted logs are kept here (default mysql/binlogs)
#   BINLOG_KEEP_DAYS         days they are kept here (default 15, one more than the dumps)
#   BINLOG_MAX_AGE_MINUTES   for "check" (default 10)
#   BACKUP_COPY_HOOK, BACKUP_ALERT_HOOK   as in mysql/backup-run.sh. A log whose copy failed stays in BINLOG_DIR/pending and is tried again.
#                            Without a copy hook nothing leaves this server, so losing it loses the logs too; every run says so.
#   DC, DB_SERVICE           as in mysql/dump.sh
# Files: pp-binlog-<server id>-<log name>.gz.enc, encrypted like the dumps (mysql/secrets/backup.key). In BINLOG_DIR: LAST_SUCCESS (the moment
# up to which everything is copied) and FAILED. Account statements are in these logs: guard them like the dumps.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
SERVICE="${DB_SERVICE:-mysql}"
OUT="${BINLOG_DIR:-mysql/binlogs}"
KEEP_DAYS="${BINLOG_KEEP_DAYS:-15}"
MAX_AGE="${BINLOG_MAX_AGE_MINUTES:-10}"
alert() {
  [ -n "${BACKUP_ALERT_HOOK:-}" ] || return 0
  local limit=()
  ! command -v timeout >/dev/null || limit=(timeout 60)
  "${limit[@]}" "$BACKUP_ALERT_HOOK" "People Pulse MySQL log shipping FAILED on $(hostname): $*" || echo "binlog ship: the alert hook failed, nobody was told" >&2
}
die() { echo "binlog ship FAILED: $*" >&2; alert "$*"; exit 1; }
[[ $KEEP_DAYS =~ ^[1-9][0-9]*$ ]] || die "BINLOG_KEEP_DAYS must be a whole number of 1 or more"
[[ $MAX_AGE =~ ^[1-9][0-9]*$ ]] || die "BINLOG_MAX_AGE_MINUTES must be a whole number of 1 or more"

if [ "${1:-}" = check ]; then
  [ ! -e "$OUT/FAILED" ] || die "the last run did not succeed ($(cat "$OUT/FAILED"))"
  [ -f "$OUT/LAST_SUCCESS" ] || die "no log has been shipped from $OUT"
  [ -n "$(find "$OUT/LAST_SUCCESS" -mmin "-$MAX_AGE")" ] || die "nothing has been shipped for more than $MAX_AGE minutes (complete up to $(cat "$OUT/LAST_SUCCESS"))"
  echo "binlog ship: ok, complete up to $(cat "$OUT/LAST_SUCCESS")"
  exit 0
fi
[ $# -eq 0 ] || die "usage: binlog-ship.sh [check]"

mkdir -p "$OUT/pending"; chmod 700 "$OUT" "$OUT/pending"
if command -v flock >/dev/null; then
  exec 9>"$OUT/.lock"
  flock -n 9 || { echo "binlog ship: another run is still going" >&2; exit 0; }
fi
reason="stopped before anything was read"
finish() {
  local code=$?
  if [ "$code" != 0 ]; then
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $reason" >"$OUT/FAILED"
    echo "binlog ship FAILED: $reason" >&2
    # this runs every few minutes: tell a person at the first failure, then once an hour while it lasts
    if [ -z "$(find "$OUT/ALERTED" -mmin -60 2>/dev/null)" ]; then
      touch "$OUT/ALERTED"
      alert "$reason"
    fi
  fi
}
trap finish EXIT
trap 'exit 130' INT TERM HUP
[ -s mysql/secrets/backup.key ] || { reason="mysql/secrets/backup.key is missing or empty"; exit 1; }

sql() { "${DC[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -uroot -e "$1"' sh "$1" | tr -d '\r'; }

reason="the database does not answer"
uuid=$(sql "SELECT @@server_uuid")
[[ $uuid =~ ^[0-9a-f-]{36}$ ]] || { reason="the server id cannot be read"; exit 1; }
current=$(sql "SHOW BINARY LOG STATUS" | cut -f1)
[[ $current =~ ^[A-Za-z0-9_-]+\.[0-9]+$ ]] || { reason="binary logging is off: there is nothing to ship"; exit 1; }
# everything committed before this moment is in a closed log after the flush below
covered=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# a log that holds only its two opening events is left open, so a quiet night does not make hundreds of files
if [ "$(sql "SHOW BINLOG EVENTS IN '$current' LIMIT 3" | grep -c .)" -gt 2 ]; then
  reason="the current log could not be closed"
  sql "FLUSH BINARY LOGS" >/dev/null
  current=$(sql "SHOW BINARY LOG STATUS" | cut -f1)
fi

reason="the list of logs cannot be read"
logs=$(sql "SHOW BINARY LOGS" | cut -f1)
shipped=0
for log in $logs; do
  # the list is in order. Stop at the open log: MySQL may have rotated since it was asked, and a log after that one may still be written to;
  # a copy of an unfinished log would never be taken again, and its later changes would be missing from a restore without anyone knowing
  [ "$log" != "$current" ] || break
  [[ $log =~ ^[A-Za-z0-9_-]+\.[0-9]+$ ]] || { reason="unexpected log name"; exit 1; }
  name="pp-binlog-$uuid-$log.gz.enc"
  [ ! -e "$OUT/$name" ] || continue
  if [ ! -e "$OUT/pending/$name" ]; then
    reason="$log could not be read and encrypted"
    "${DC[@]}" exec -T "$SERVICE" sh -c 'cat "/var/lib/mysql/$1"' sh "$log" \
      | gzip | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:mysql/secrets/backup.key -out "$OUT/pending/$name.partial"
    mv "$OUT/pending/$name.partial" "$OUT/pending/$name"
  fi
  if [ -n "${BACKUP_COPY_HOOK:-}" ]; then
    reason="the off-server copy of $log failed; it is kept in $OUT/pending and tried again"
    "$BACKUP_COPY_HOOK" "$OUT/pending/$name" >/dev/null
  fi
  mv "$OUT/pending/$name" "$OUT/$name"
  shipped=$((shipped + 1))
done
find "$OUT" -maxdepth 1 -name 'pp-binlog-*.gz.enc' -mtime "+$KEEP_DAYS" -delete
echo "$covered" >"$OUT/LAST_SUCCESS"
rm -f "$OUT/FAILED" "$OUT/ALERTED"
[ -n "${BACKUP_COPY_HOOK:-}" ] || echo "binlog ship: no BACKUP_COPY_HOOK: these logs exist on this server only"
echo "binlog ship: $shipped new log(s), complete up to $covered"
