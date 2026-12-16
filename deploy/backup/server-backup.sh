#!/usr/bin/env bash
# The daily backup of the preview (SQLite) stack, run on the server's host by cron (S-273, docs/BACKUP_SQLITE.md).
#   bash backup/server-backup.sh          take a set in the app container and mirror the container's backup folder to the host
#   bash backup/server-backup.sh check    exit 1 when the last run failed or the last good one is older than BACKUP_MAX_AGE_HOURS
# Settings (environment):
#   BACKUP_HOST_DIR        host folder (default <deploy>/backup/out). The sets are in <it>/sets: that is what the other computer pulls.
#   BACKUP_WITH_FILES      1: the set also holds the photos and recordings the rows point to. Default 0.
#   BACKUP_MEDIA           1: also a set of the media content store (dist/scripts/media-backup.cjs). Default 0.
#   BACKUP_MAX_AGE_HOURS   for "check" (default 36)
#   BACKUP_ALERT_HOOK      an executable of your own that tells a person; $1 is one line. Not set: the failure shows in <host dir>/FAILED only.
#   BACKUP_ALLOW_DEV_KEY   1: accept a set made with the public development key (a rehearsal only; it keeps nothing secret)
#   DC                     the compose command (default: docker compose -f docker-compose.staging.yml)
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
OUT="${BACKUP_HOST_DIR:-$PWD/backup/out}"
MAX_AGE="${BACKUP_MAX_AGE_HOURS:-36}"
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml}"
alert() {
  [ -n "${BACKUP_ALERT_HOOK:-}" ] || return 0
  "$BACKUP_ALERT_HOOK" "People Pulse backup FAILED on $(hostname): $*" || echo "backup: the alert hook failed, nobody was told" >&2
}
die() { echo "backup FAILED: $*" >&2; alert "$*"; exit 1; }
[[ $MAX_AGE =~ ^[1-9][0-9]*$ ]] || die "BACKUP_MAX_AGE_HOURS must be a whole number of 1 or more"

if [ "${1:-}" = check ]; then
  [ ! -e "$OUT/FAILED" ] || die "the last run did not succeed ($(cat "$OUT/FAILED"))"
  [ -f "$OUT/LAST_SUCCESS" ] || die "no successful backup is recorded in $OUT"
  [ -n "$(find "$OUT/LAST_SUCCESS" -mmin "-$((MAX_AGE * 60))")" ] || die "the last good backup is older than $MAX_AGE hours ($(cat "$OUT/LAST_SUCCESS"))"
  echo "backup: ok, last good: $(cat "$OUT/LAST_SUCCESS")"
  exit 0
fi
[ $# -eq 0 ] || die "usage: server-backup.sh [check]"

mkdir -p "$OUT"; chmod 700 "$OUT"
if command -v flock >/dev/null; then
  exec 9>"$OUT/.lock"
  flock -n 9 || die "another backup is still running"
fi
reason="stopped before the backup"
finish() {
  local code=$?
  rm -rf "$OUT/.new" "$OUT/.log"
  if [ "$code" != 0 ]; then
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $reason" >"$OUT/FAILED"
    echo "backup FAILED: $reason" >&2
    alert "$reason"
  fi
}
trap finish EXIT
trap 'exit 130' INT TERM HUP
rm -rf "$OUT/.new"

args=()
[ "${BACKUP_WITH_FILES:-0}" != 1 ] || args=(--with-files)
reason="the backup in the app container failed"
"${DC[@]}" exec -T app node dist/scripts/backup.cjs "${args[@]}" >"$OUT/.log" 2>&1 || { cat "$OUT/.log" >&2; exit 1; }
cat "$OUT/.log"
if [ "${BACKUP_ALLOW_DEV_KEY:-0}" != 1 ] && grep -q "public DEV key" "$OUT/.log"; then
  reason="CIVIC_BACKUP_KEY is not set: the set is made with the public development key, which keeps nothing secret"; exit 1
fi
if [ "${BACKUP_MEDIA:-0}" = 1 ]; then
  reason="the media store backup in the app container failed"
  "${DC[@]}" exec -T app node dist/scripts/media-backup.cjs backup
fi

reason="the backup folder could not be copied out of the container"
"${DC[@]}" cp app:/var/lib/pulse/backups/. "$OUT/.new" >/dev/null
chmod -R go-rwx "$OUT/.new"
reason="the copied folder holds no manifest"
compgen -G "$OUT/.new/civic-*.manifest.json" >/dev/null
# the host folder follows the container's: its rotation is the rotation here too
rm -rf "$OUT/.old"
[ ! -d "$OUT/sets" ] || mv "$OUT/sets" "$OUT/.old"
mv "$OUT/.new" "$OUT/sets"
rm -rf "$OUT/.old"
latest=$(cd "$OUT/sets" && ls civic-*.manifest.json | tail -n 1)
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $latest" >"$OUT/LAST_SUCCESS"
rm -f "$OUT/FAILED"
echo "backup: ok $latest is in $OUT/sets"
