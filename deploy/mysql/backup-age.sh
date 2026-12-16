#!/usr/bin/env bash
# How old are the last backup and the last shipped log? (S-273)  Prints both ages and exits 1 when either is past its limit, when a run failed,
# or when no run is recorded. Read-only: it changes nothing. Run it from cron, from the daily check timer, or from a monitor outside the server.
#   bash mysql/backup-age.sh
# Settings (environment; the same names as mysql/backup-run.sh and mysql/binlog-ship.sh, and the same settings file):
#   BACKUP_DIR (default mysql/dumps), BACKUP_MAX_AGE_HOURS (default 36)
#   BINLOG_DIR (default mysql/binlogs), BINLOG_MAX_AGE_MINUTES (default 10)
#   BACKUP_AGE_NOW   the moment to measure from, as a time `date -d` reads (tests only; default: now)
# The time of a run is the one written INSIDE LAST_SUCCESS by the scripts, not the file's own date, which a copy or a restore changes.
# This proves how recent the records on THIS server are. It does not prove that a copy exists anywhere else.
set -euo pipefail
cd "$(dirname "$0")/.."
BACKUPS="${BACKUP_DIR:-mysql/dumps}"
LOGS="${BINLOG_DIR:-mysql/binlogs}"
MAX_H="${BACKUP_MAX_AGE_HOURS:-36}"
MAX_M="${BINLOG_MAX_AGE_MINUTES:-10}"
[[ $MAX_H =~ ^[1-9][0-9]*$ ]] || { echo "backup age: BACKUP_MAX_AGE_HOURS must be a whole number of 1 or more" >&2; exit 2; }
[[ $MAX_M =~ ^[1-9][0-9]*$ ]] || { echo "backup age: BINLOG_MAX_AGE_MINUTES must be a whole number of 1 or more" >&2; exit 2; }
NOW=$(date -u -d "${BACKUP_AGE_NOW:-now}" +%s) || { echo "backup age: BACKUP_AGE_NOW is not a time" >&2; exit 2; }
bad=0

# check <label> <dir> <limit in minutes> <limit as text>
check() {
  local label=$1 dir=$2 limit=$3 text=$4 line stamp then age
  if [ -e "$dir/FAILED" ]; then echo "$label: the last run FAILED ($(cat "$dir/FAILED"))"; bad=1; fi
  if [ ! -f "$dir/LAST_SUCCESS" ]; then echo "$label: no successful run is recorded in $dir"; bad=1; return; fi
  line=$(cat "$dir/LAST_SUCCESS")
  stamp=${line%% *}
  if ! then=$(date -u -d "$stamp" +%s 2>/dev/null); then echo "$label: cannot read the time in $dir/LAST_SUCCESS ($stamp)"; bad=1; return; fi
  age=$(((NOW - then) / 60))
  [ "$age" -ge 0 ] || age=0
  if [ "$age" -gt "$limit" ]; then
    echo "$label: last ok $stamp, ${age} minutes ago, OLDER than the limit of $text"
    bad=1
  else
    echo "$label: last ok $stamp, ${age} minutes ago (limit $text)"
  fi
}
check "last backup" "$BACKUPS" $((MAX_H * 60)) "$MAX_H hours"
check "last shipped log" "$LOGS" "$MAX_M" "$MAX_M minutes"
if [ "$bad" = 0 ]; then echo "backup age: ok (the records on this server; a copy held elsewhere is not checked here)"; else echo "backup age: PAST A LIMIT" >&2; fi
exit "$bad"
