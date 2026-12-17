#!/usr/bin/env bash
# Copies the NEWEST encrypted backup set (S-273) from the app container to an S3-compatible bucket (Google Cloud Storage interoperability
# mode works). Run on the server's host by cron after the daily backup. Only the files of that set are sent: civic-<stamp>.*.db.enc and the
# manifest, which goes last (a manifest in the bucket means the set is complete). Plain "pre-migrate-*.db" files are never sent.
# The files are already encrypted with CIVIC_BACKUP_KEY, which is never on the server's bucket path: keep its copy somewhere else.
#   bash backup/copy-sets-to-bucket.sh          copy the newest set
#   bash backup/copy-sets-to-bucket.sh check    exit 1 when the last copy failed or is older than BACKUP_BUCKET_MAX_AGE_HOURS (default 36)
# Settings come from BUCKET_ENV_FILE (default <deploy>/backup/bucket.env, mode 600, made by backup/set-bucket-key.sh):
#   S3_COPY_ENDPOINT (https://storage.googleapis.com), S3_COPY_BUCKET, S3_COPY_REGION (auto), S3_COPY_ACCESS_KEY, S3_COPY_SECRET_KEY
# Other: CONTAINER (default people-pulse-app-1), DOCKER (default docker), BACKUP_BUCKET_PREFIX (default backups/sqlite/),
#        BACKUP_ALERT_HOOK (an executable that is told one line on failure), BACKUP_BUCKET_OUT (state folder, default <deploy>/backup/out).
# Give the key only "create" and "view" objects on the bucket (the view lets the copy be read back and its size checked): a taken-over server
# then cannot delete or overwrite the copies.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${BUCKET_ENV_FILE:-$here/bucket.env}"
OUT="${BACKUP_BUCKET_OUT:-$here/out}"
CONTAINER="${CONTAINER:-people-pulse-app-1}"
DOCKER="${DOCKER:-docker}"
PREFIX="${BACKUP_BUCKET_PREFIX:-backups/sqlite/}"
MAX_AGE="${BACKUP_BUCKET_MAX_AGE_HOURS:-36}"
HOOK="${COPY_HOOK:-$here/../mysql/copy-hook-s3.sh}"
[ -f "$HOOK" ] || HOOK="$here/copy-hook-s3.sh"
alert() { [ -n "${BACKUP_ALERT_HOOK:-}" ] || return 0; "$BACKUP_ALERT_HOOK" "People Pulse bucket copy FAILED on $(hostname): $*" || true; }
die() { echo "bucket copy FAILED: $*" >&2; mkdir -p "$OUT"; echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >"$OUT/BUCKET_FAILED"; alert "$*"; exit 1; }
[[ $MAX_AGE =~ ^[1-9][0-9]*$ ]] || die "BACKUP_BUCKET_MAX_AGE_HOURS must be a whole number of 1 or more"

if [ "${1:-}" = check ]; then
  [ ! -e "$OUT/BUCKET_FAILED" ] || die "the last copy did not succeed ($(cat "$OUT/BUCKET_FAILED"))"
  [ -f "$OUT/BUCKET_LAST_SUCCESS" ] || die "no successful bucket copy is recorded in $OUT"
  [ -n "$(find "$OUT/BUCKET_LAST_SUCCESS" -mmin "-$((MAX_AGE * 60))")" ] || die "the last bucket copy is older than $MAX_AGE hours ($(cat "$OUT/BUCKET_LAST_SUCCESS"))"
  echo "bucket copy: ok, last good: $(cat "$OUT/BUCKET_LAST_SUCCESS")"; exit 0
fi
[ $# -eq 0 ] || die "usage: copy-sets-to-bucket.sh [check]"

[ -f "$ENV_FILE" ] || die "$ENV_FILE does not exist: run backup/set-bucket-key.sh first"
if [ "$(stat -c %a "$ENV_FILE" 2>/dev/null || echo 600)" != 600 ]; then die "$ENV_FILE must have mode 600"; fi
[ -x "$HOOK" ] || [ -f "$HOOK" ] || die "the S3 copy hook is missing ($HOOK)"
set -a; . "$ENV_FILE"; set +a
export S3_COPY_ENDPOINT S3_COPY_BUCKET S3_COPY_REGION S3_COPY_ACCESS_KEY S3_COPY_SECRET_KEY

manifest=$("$DOCKER" exec "$CONTAINER" ls /var/lib/pulse/backups 2>/dev/null | grep -E '^civic-[0-9]{8}T[0-9]{6}Z\.manifest\.json$' | sort | tail -n 1) || true
[ -n "$manifest" ] || die "the app container holds no backup set"
stamp=${manifest%.manifest.json}
if [ -f "$OUT/BUCKET_LAST_STAMP" ] && [ "$(cat "$OUT/BUCKET_LAST_STAMP")" = "$stamp" ]; then
  # a key that may only create cannot overwrite: a set already sent is not sent again, and counts as a success
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $stamp (already in the bucket)" >"$OUT/BUCKET_LAST_SUCCESS"; rm -f "$OUT/BUCKET_FAILED"
  echo "bucket copy: set $stamp was already sent"; exit 0
fi
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
files=$("$DOCKER" exec "$CONTAINER" ls /var/lib/pulse/backups | grep -E "^${stamp}\.[a-z]+\.db\.enc\$" | sort) || true
[ -n "$files" ] || die "the set $stamp has no data files"
while read -r f; do "$DOCKER" cp "$CONTAINER:/var/lib/pulse/backups/$f" "$work/$f" >/dev/null || die "could not copy $f out of the container"; done <<<"$files"
"$DOCKER" cp "$CONTAINER:/var/lib/pulse/backups/$manifest" "$work/$manifest" >/dev/null || die "could not copy the manifest out of the container"
for f in $files $manifest; do
  S3_COPY_PREFIX="$PREFIX$stamp/" bash "$HOOK" "$work/$f" || die "the upload of $f failed"
done
mkdir -p "$OUT"; chmod 700 "$OUT"
echo "$stamp" >"$OUT/BUCKET_LAST_STAMP"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $stamp" >"$OUT/BUCKET_LAST_SUCCESS"; rm -f "$OUT/BUCKET_FAILED"
echo "bucket copy: ok, set $stamp is in $S3_COPY_BUCKET/$PREFIX$stamp/"
