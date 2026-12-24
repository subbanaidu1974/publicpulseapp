#!/usr/bin/env bash
# Encrypted copy of the app's volume (/var/lib/pulse), for the loss of the server (S-273). The dumps of mysql/dump.sh are not enough: the app
# also needs the SQLite files it was switched from, the record of the switch and the stores that are still on SQLite.
#   bash mysql/app-volume.sh save [folder]    default mysql/dumps; stops the app for the copy and starts it again
#   bash mysql/app-volume.sh load <file>      into an EMPTY volume (a new server); leaves the app stopped
# load unpacks the copy, UNENCRYPTED, into a private folder beside <file> (or under RESTORE_TMP) and removes it again, so it needs free disk
# of about the size of <file>. It is not streamed into the container: 1.1 GB streamed that way stalled Docker Desktop (2026-12-24).
# Save after the switch to MySQL and after every release, and copy the file off the server with the dumps. It is encrypted with
# mysql/secrets/backup.key. staging.env and mysql/secrets/ are not in it: keep their own copy somewhere safe, apart from the backups.
# APP_IMAGE must name the running release (or ../release.env does). DC as in mysql/dump.sh.
set -euo pipefail
here=$(pwd)
cd "$(dirname "$0")/.."
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
die() { echo "app volume: $*" >&2; exit 1; }
if [ -z "${APP_IMAGE:-}" ] && [ -f ../release.env ]; then APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); fi
[ -n "${APP_IMAGE:-}" ] || die "APP_IMAGE is not set and ../release.env names no release: without it an older image could start"
export APP_IMAGE
[ -s mysql/secrets/backup.key ] || die "mysql/secrets/backup.key is missing or empty"
export MSYS2_ARG_CONV_EXCL="${MSYS2_ARG_CONV_EXCL:+$MSYS2_ARG_CONV_EXCL;}/var/lib/pulse" # Git Bash on Windows: a path inside the container
in_volume() { "${DC[@]}" run --rm -T --no-deps --entrypoint "$1" app "${@:2}"; }
umask 077

case ${1:-} in
  save)
    OUT="${2:-mysql/dumps}"
    case $OUT in /* | [A-Za-z]:*) ;; *) [ $# -lt 2 ] || OUT=$here/$OUT ;; esac
    mkdir -p "$OUT"
    FILE="$OUT/pp-app-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.enc"
    "${DC[@]}" stop app >&2
    trap '"${DC[@]}" up -d --wait app >&2' EXIT # also when the copy fails
    in_volume tar -C /var/lib/pulse -cf - . | gzip | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:mysql/secrets/backup.key -out "$FILE.partial"
    mv "$FILE.partial" "$FILE"
    echo "$FILE"
    ;;
  load)
    [ $# -eq 2 ] || die "usage: app-volume.sh load <file>"
    case $2 in /* | [A-Za-z]:*) FILE=$2 ;; *) FILE=$here/$2 ;; esac
    [ -r "$FILE" ] || die "cannot read $FILE"
    found=$(in_volume sh -c 'find /var/lib/pulse -name "*.db" | head -n 1' | tr -d '\r')
    [ -z "$found" ] || die "the volume already holds a database ($found): load into an empty one"
    tmp=$(mktemp -d "${RESTORE_TMP:-$(dirname "$FILE")}/pp-app-load.XXXXXX") || die "cannot make a temporary folder (set RESTORE_TMP)"
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 130' INT TERM HUP
    openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "$FILE" -out "$tmp/app.tar.gz" || die "cannot unpack the file (wrong key, damaged file or full disk)"
    gzip -dc "$tmp/app.tar.gz" | tar -tf - >/dev/null || die "the file cannot be read back to its end"
    chmod 644 "$tmp/app.tar.gz" # the container's user is not the owner; the folder stays closed to other users of this computer
    src=$tmp/app.tar.gz
    command -v cygpath >/dev/null && src=$(cygpath -am "$src") # Git Bash on Windows: Docker needs a Windows path
    MSYS_NO_PATHCONV=1 "${DC[@]}" run --rm -T --no-deps -v "$src:/restore/app.tar.gz:ro" --entrypoint tar app -C /var/lib/pulse -xzf /restore/app.tar.gz </dev/null
    echo "app volume: loaded. Now start the app and check /readyz."
    ;;
  *) die "usage: app-volume.sh save [folder] | load <file>" ;;
esac
