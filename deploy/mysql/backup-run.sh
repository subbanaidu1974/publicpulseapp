#!/usr/bin/env bash
# The scheduled MySQL backup (S-273): dump.sh, a read-back of the file, rotation, and a failure that can be seen. Run from anywhere;
# mysql/systemd/pp-mysql-backup.timer runs it daily (install steps: docs/backend/MYSQL_ON_VPS.md).
#   bash mysql/backup-run.sh          one backup
#   bash mysql/backup-run.sh check    exit 1 when the last run failed or the last good backup is older than BACKUP_MAX_AGE_HOURS
# Settings (environment; the service reads /etc/people-pulse-backup.env):
#   BACKUP_DIR             where the dumps go (default mysql/dumps under the deploy folder; a relative path is taken from there)
#   BACKUP_KEEP            good dumps to keep (default 14)
#   BACKUP_MAX_AGE_HOURS   for "check" (default 36)
#   BACKUP_COPY_HOOK       an executable of your own that copies the file given as $1 off this server; a non-zero exit fails the backup.
#                          Not set: nothing leaves this server, and every run says so. Example: mysql/copy-hook-s3.sh.
#   BACKUP_ALERT_HOOK      an executable of your own that tells a person; $1 is one line saying what failed. Run when a backup or "check"
#                          fails. Its own failure is reported and does not change the result. Not set: the failure shows on this server only.
# In BACKUP_DIR: LAST_SUCCESS (time and file of the last good run), and FAILED while the last run did not succeed.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
OUT="${BACKUP_DIR:-mysql/dumps}"
KEEP="${BACKUP_KEEP:-14}"
MAX_AGE="${BACKUP_MAX_AGE_HOURS:-36}"
say() { echo "mysql backup: $*"; }
# at most one minute, and never a reason to change the result of the run
alert() {
  [ -n "${BACKUP_ALERT_HOOK:-}" ] || return 0
  local limit=()
  ! command -v timeout >/dev/null || limit=(timeout 60)
  "${limit[@]}" "$BACKUP_ALERT_HOOK" "People Pulse MySQL backup FAILED on $(hostname): $*" || echo "mysql backup: the alert hook failed, nobody was told" >&2
}
die() { echo "mysql backup FAILED: $*" >&2; alert "$*"; exit 1; }
[[ $KEEP =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP must be a whole number of 1 or more"
[[ $MAX_AGE =~ ^[1-9][0-9]*$ ]] || die "BACKUP_MAX_AGE_HOURS must be a whole number of 1 or more"

if [ "${1:-}" = check ]; then
  [ ! -e "$OUT/FAILED" ] || die "the last run did not succeed ($(cat "$OUT/FAILED"))"
  [ -f "$OUT/LAST_SUCCESS" ] || die "no successful backup is recorded in $OUT"
  [ -n "$(find "$OUT/LAST_SUCCESS" -mmin "-$((MAX_AGE * 60))")" ] || die "the last good backup is older than $MAX_AGE hours ($(cat "$OUT/LAST_SUCCESS"))"
  say "ok, last good backup: $(cat "$OUT/LAST_SUCCESS")"
  exit 0
fi
[ $# -eq 0 ] || die "usage: backup-run.sh [check]"

mkdir -p "$OUT"; chmod 700 "$OUT"
# one run at a time: a second one stops here and leaves the status files to the first
if command -v flock >/dev/null; then
  exec 9>"$OUT/.lock"
  flock -n 9 || die "another backup is still running"
fi

WORK=""
reason="stopped before the dump"
finish() {
  local code=$?
  [ -z "$WORK" ] || rm -rf "$WORK"
  if [ "$code" != 0 ]; then
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $reason" >"$OUT/FAILED"
    echo "mysql backup FAILED: $reason" >&2
    alert "$reason"
  fi
}
trap finish EXIT
trap 'exit 130' INT TERM HUP

[ -s mysql/secrets/backup.key ] || { reason="mysql/secrets/backup.key is missing or empty"; exit 1; }
rm -rf "$OUT"/.work.* # left by a run that was killed
WORK=$(mktemp -d "$OUT/.work.XXXXXX")

# the dump is made and read back in a work folder, so a file that is not complete never sits among the good ones
reason="the dump did not finish (dump.sh)"
bash mysql/dump.sh "$WORK" >/dev/null
made=("$WORK"/pp-*.sql.gz.enc)
[ -f "${made[0]}" ] || { reason="dump.sh made no file"; exit 1; }
reason="the file cannot be read back, or the dump in it is cut short"
openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "${made[0]}" | gunzip | tail -n 5 | grep '^-- Dump completed' >/dev/null
FILE="$OUT/$(basename "${made[0]}")"
chmod 600 "${made[0]}"
mv "${made[0]}" "$FILE"

# rotate only after a good dump exists; the names sort by time
shopt -s nullglob
all=("$OUT"/pp-*.sql.gz.enc)
for ((i = 0; i < ${#all[@]} - KEEP; i++)); do rm -f -- "${all[i]}"; done

if [ -n "${BACKUP_COPY_HOOK:-}" ]; then
  reason="the off-server copy hook failed; the dump is kept at $FILE"
  "$BACKUP_COPY_HOOK" "$FILE"
  say "off-server copy hook done"
else
  say "no BACKUP_COPY_HOOK: this backup exists on this server only"
fi

echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $FILE" >"$OUT/LAST_SUCCESS"
rm -f "$OUT/FAILED"
say "ok $FILE ($(wc -c <"$FILE" | tr -d ' ') bytes, ${#all[@]} dumps before rotation, keeping $KEEP)"
