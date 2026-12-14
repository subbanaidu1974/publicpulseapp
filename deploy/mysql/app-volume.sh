#!/usr/bin/env bash
# Encrypted copy of the app's volume (/var/lib/pulse), for the loss of the server (S-273). The dumps of mysql/dump.sh are not enough: the app
# also needs the SQLite files it was switched from, the record of the switch and the stores that are still on SQLite.
#   bash mysql/app-volume.sh save [folder]    default mysql/dumps; stops the app for the copy and starts it again
#   bash mysql/app-volume.sh load <file>      into an EMPTY volume (a new server); leaves the app stopped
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
    plain() { openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "$FILE" | gunzip; }
    plain | tar -tf - >/dev/null || die "the file cannot be read back to its end"
    found=$(in_volume sh -c 'find /var/lib/pulse -name "*.db" | head -n 1' | tr -d '\r')
    [ -z "$found" ] || die "the volume already holds a database ($found): load into an empty one"
    plain | in_volume tar -C /var/lib/pulse -xf -
    echo "app volume: loaded. Now start the app and check /readyz."
    ;;
  *) die "usage: app-volume.sh save [folder] | load <file>" ;;
esac
