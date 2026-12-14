#!/usr/bin/env bash
# Point-in-time restore (S-273): loads a dump into an EMPTY server, then replays the shipped binary logs up to a moment, with MySQL's own
# replication applier. Needs no mysqlbinlog. Run from anywhere:
#   bash mysql/pitr.sh <dump file> <folder with the pp-binlog-*.gz.enc files> <until>
# <until>: "latest", or a time with a zone, e.g. 2026-12-14T10:15:00Z. Transactions committed BEFORE it are restored, none at or after it.
# A time the copied logs do not reach is refused. "latest" takes what is in the folder and says how far that goes: it cannot know of a newer
# log that was not fetched, so compare with the destination's listing.
# Restore into a new server, never the live one. Refuses a server that has People Pulse tables, a moment before the dump, a missing or gapped
# run of logs, and a log that is cut short. Only the pp_
# databases are replayed; users and grants are not: run the db-users job afterwards, then take a new dump at once.
# PITR_TIMEOUT_SECONDS (default 3600) ends the wait for a replay that does not finish.
# APP_IMAGE must name an app image (Node reads the logs; ../release.env names it on the server). DC, DB_SERVICE as in mysql/dump.sh.
set -euo pipefail
here=$(pwd)
cd "$(dirname "$0")/.."
read -r -a COMPOSE <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
SERVICE="${DB_SERVICE:-mysql}"
die() { echo "pitr: $*" >&2; exit 1; }
[ $# -eq 3 ] || die "usage: pitr.sh <dump file> <log folder> <until: latest or 2026-12-14T10:15:00Z>"
abs() { case $1 in /* | [A-Za-z]:*) echo "$1" ;; *) echo "$here/$1" ;; esac; }
DUMP=$(abs "$1") LOGS=$(abs "$2") UNTIL=$3
[ -r "$DUMP" ] || die "cannot read $DUMP"
[ -d "$LOGS" ] || die "$LOGS is not a folder"
[[ $UNTIL = latest || $UNTIL =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[T\ ][0-9:.]+(Z|[+-][0-9]{2}:?[0-9]{2})$ ]] || die 'the moment is "latest" or a time with a zone, e.g. 2026-12-14T10:15:00Z'
if [ -z "${APP_IMAGE:-}" ] && [ -f ../release.env ]; then APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); fi
[ -n "${APP_IMAGE:-}" ] || die "APP_IMAGE is not set and ../release.env names no release"
export APP_IMAGE
[ -s mysql/secrets/backup.key ] || die "mysql/secrets/backup.key is missing or empty"
plain() { openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "$1" | gunzip; }

# where the dump's server and log stood
head=$(plain "$DUMP" 2>/dev/null | head -n 60 || true)
uuid=$(sed -n 's/^-- PP-SERVER-UUID \([0-9a-f-]\{36\}\).*/\1/p' <<<"$head")
start=$(sed -n "s/^-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='\([A-Za-z0-9_.-]*\)', SOURCE_LOG_POS=\([0-9]*\);.*/\1 \2/p" <<<"$head")
[ -n "$uuid" ] && [ -n "$start" ] || die "the dump records no server id and log position (made before mysql/dump.sh did): it cannot be rolled forward"
read -r first_log first_pos <<<"$start"
prefix=${first_log%.*} number=$((10#${first_log##*.}))
if [ "$UNTIL" != latest ]; then
  stamp=$(basename "$DUMP" | sed -n 's/^pp-\([0-9]\{4\}\)\([0-9][0-9]\)\([0-9][0-9]\)T\([0-9][0-9]\)\([0-9][0-9]\)\([0-9][0-9]\)Z.*/\1-\2-\3T\4:\5:\6Z/p')
  [ -z "$stamp" ] || [ "$(date -u -d "$UNTIL" +%s)" -ge "$(date -u -d "$stamp" +%s)" ] || die "$UNTIL is before this dump was made ($stamp): use an older dump"
fi

# the logs from that one on, without a hole
files=()
for ((n = number; ; n++)); do
  f="$LOGS/pp-binlog-$uuid-$prefix.$(printf '%06d' "$n").gz.enc"
  [ -e "$f" ] || break
  files+=("$f")
done
[ ${#files[@]} -gt 0 ] || die "there is no copy of $first_log, where the dump left off: fetch the logs, or restore the dump alone (mysql/restore.sh)"
newest=$(find "$LOGS" -maxdepth 1 -name "pp-binlog-$uuid-$prefix.*.gz.enc" | sed 's/\.gz\.enc$//; s/.*\.//' | sort -n | tail -n 1)
[ -z "$newest" ] || [ $((10#$newest)) -lt $((number + ${#files[@]})) ] || die "log $prefix.$(printf '%06d' $((number + ${#files[@]}))) is missing while later ones exist: fetch it, or restore without it from the dump alone (restore.sh)"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export MSYS2_ARG_CONV_EXCL="${MSYS2_ARG_CONV_EXCL:+$MSYS2_ARG_CONV_EXCL;}/var/lib/mysql;/certs;//" # Git Bash on Windows: paths inside containers, and a script that starts with "//"
# read every log and find where to stop, before anything is loaded
use=() end=0 last="-" kind="" closed="-"
for f in "${files[@]}"; do
  plain "$f" >"$WORK/log" || die "$f cannot be decrypted to its end"
  line=$("${COMPOSE[@]}" run --rm -T --no-deps -e PP_BINLOG_CUT=1 --entrypoint node app --input-type=module -e "$(cat mysql/binlog-cut.mjs)" -- "$UNTIL" <"$WORK/log" | tr -d '\r')
  read -r kind position seen written <<<"$line"
  [[ $kind = cut || $kind = end ]] && [[ $position =~ ^[0-9]+$ ]] || die "$f: $line"
  use+=("$f") end=$position
  [ "$seen" = - ] || last=$seen
  closed=$written
  [ "$kind" != cut ] || break
done
# refuse less than was asked for
[ ${#use[@]} -gt 1 ] || [ "$end" -ge "$first_pos" ] || die "$UNTIL is before the dump was taken (or the first log is not the one the dump was made on): use an older dump"
if [ "$UNTIL" != latest ] && [ "$kind" != cut ]; then
  [ "$closed" != - ] && [ "$(date -u -d "$closed" +%s)" -ge "$(date -u -d "$UNTIL" +%s)" ] || die "the copied logs reach only $closed, not $UNTIL: fetch the later logs, or ask for an earlier moment or \"latest\""
fi

started=$(date +%s)
bash mysql/restore.sh "$DUMP"
if [ ${#use[@]} -eq 1 ] && [ "$end" -le "$first_pos" ]; then
  echo "pitr: no change after the dump to replay (${#files[@]} log(s) from $first_log on). The databases are as the dump has them."
  exit 0
fi

client() { "${COMPOSE[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -uroot -e "$1"' sh "$1" | tr -d '\r'; }
[ "$(client "SELECT COUNT(*) FROM performance_schema.replication_connection_configuration")" = 0 ] || die "this server is set up as a replica: restore into one that is not"
relay=$(client "SELECT @@relay_log_basename")
[[ $relay =~ ^/var/lib/mysql/[A-Za-z0-9._-]+$ ]] || die "unexpected relay log name: $relay"
# the logs become the relay logs of a replication channel that has no source
index="" i=0
for f in "${use[@]}"; do
  i=$((i + 1)); part=$(printf '%s.%06d' "$relay" "$i")
  plain "$f" | "${COMPOSE[@]}" exec -T "$SERVICE" sh -c 'cat >"$1" && chown mysql:mysql "$1"' sh "$part"
  index="$index./${part##*/}"$'\n'
done
printf '%s' "$index" | "${COMPOSE[@]}" exec -T "$SERVICE" sh -c 'cat >"$1" && chown mysql:mysql "$1"' sh "$relay.index"
name=${relay##*/}
last_part=$(printf '%s.%06d' "$name" "$i")
server_id=$(client "SELECT @@server_id")
# a server skips changes that carry its own id, and the logs carry the id of the server they came from
client "SET GLOBAL server_id = 4000000001; CHANGE REPLICATION FILTER REPLICATE_WILD_DO_TABLE = ('pp\\\\_%.%'); CHANGE REPLICATION SOURCE TO RELAY_LOG_FILE = '$name.000001', RELAY_LOG_POS = $first_pos, SOURCE_HOST = 'pitr-none'; START REPLICA SQL_THREAD UNTIL RELAY_LOG_FILE = '$last_part', RELAY_LOG_POS = $end"
status() { "${COMPOSE[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -e "SHOW REPLICA STATUS\G"' | tr -d '\r' | sed -n "s/^ *$1: //p"; }
limit=$(($(date +%s) + ${PITR_TIMEOUT_SECONDS:-3600}))
while [ "$(status Replica_SQL_Running)" = Yes ]; do
  [ "$(date +%s)" -lt "$limit" ] || die "the replay has not ended after ${PITR_TIMEOUT_SECONDS:-3600} s (at $(status Relay_Log_File) $(status Relay_Log_Pos)). It is still running: look at SHOW REPLICA STATUS. A longer PITR_TIMEOUT_SECONDS needs a new start on an empty server"
  sleep 1
done
error=$(status Last_SQL_Errno) at_file=$(status Relay_Log_File) at_pos=$(status Relay_Log_Pos)
[ "$error" = 0 ] || die "the replay stopped with error $error: $(status Last_SQL_Error). The databases are incomplete: start again on an empty server"
[ "$at_file" = "$last_part" ] && [ "$at_pos" -ge "$end" ] || die "the replay stopped at $at_file $at_pos, not at $last_part $end: the databases are incomplete"
client "STOP REPLICA; RESET REPLICA ALL; CHANGE REPLICATION FILTER REPLICATE_WILD_DO_TABLE = (); SET GLOBAL server_id = $server_id"
echo "pitr: replayed ${#use[@]} log(s) up to $UNTIL in $(($(date +%s) - started)) s, dump load included. Last change restored was committed $last; the logs read reach $closed."
echo "pitr: now run the db-users job, start the app, check it, and take a new dump (mysql/dump.sh)."
