#!/usr/bin/env bash
# Rehearses the opt-in password files of mysql/switch.sh (SECRET_FILES=1, S-272) on THIS machine, with the staging compose files and the scripts
# of deploy/mysql: switch with passwords in staging.env, move them into files in the app volume, rotate every application user, a leak, an
# ordinary deploy, cutover back. Throwaway project, volumes and passwords, removed at the end. No server, no pull.
#   APP_IMAGE=people-pulse:<commit> bash deploy/mysql/drills/secret-files.sh
# APP_IMAGE must be an app image of THIS release already built here (its server and jobs are used as they are); mysql:8.4 must be present.
# Env: DRILL_PORT (default 3503), DRILL_PROJECT (default pp-dbdrill-files), KEEP=1.
set -euo pipefail
: "${APP_IMAGE:?name an app image that is already on this machine}"
export APP_IMAGE
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PORT=${DRILL_PORT:-3503}
PROJECT=${DRILL_PROJECT:-pp-dbdrill-files}
# the clean-up removes this project's containers AND volumes: never let it name a project that holds anything
[[ $PROJECT == pp-dbdrill* ]] || { echo "DRILL_PROJECT must start with pp-dbdrill" >&2; exit 1; }
docker image inspect "$APP_IMAGE" mysql:8.4 >/dev/null
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ] || { echo "containers of project $PROJECT exist already" >&2; exit 1; }
WORK=$(mktemp -d)
D=$WORK/deploy
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'DRILL FAILED: %s\n' "$*" >&2; exit 1; }
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }

mkdir -p "$D/mysql"
cp "$REPO/deploy/docker-compose.mysql.staging.yml" "$D/"
sed "s/127\.0\.0\.1:3200:3000/127.0.0.1:$PORT:3000/" "$REPO/deploy/docker-compose.staging.yml" >"$D/docker-compose.staging.yml"
cp "$REPO"/deploy/mysql/*.sh "$D/mysql/"
# Git Bash on Windows: keep the paths inside containers as they are
if command -v cygpath >/dev/null; then export MSYS2_ARG_CONV_EXCL='app:;/var/lib/pulse;/certs;/app/'; fi

cd "$D"
# the scripts of deploy/mysql read DC, a string
export DC="docker compose -p $PROJECT -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml"
read -r -a DC_A <<<"$DC"
dc() { "${DC_A[@]}" "$@"; }
cleanup() {
  code=$?
  [ $code = 0 ] || { dc logs --tail 15 app 2>/dev/null || true; }
  if [ "${KEEP:-0}" != 1 ]; then
    ( cd "$D" && dc --profile job down -v --remove-orphans >/dev/null 2>&1 ) || true
    cd /; rm -rf "$WORK"
  else echo "left running: project $PROJECT, files in $D"; fi
}
trap cleanup EXIT

{ echo "APP_URL=http://127.0.0.1:$PORT"
  echo "CIVIC_DEV_MASTER_KEY=$(openssl rand -hex 32)"
  echo "CIVIC_BACKUP_KEY=$(openssl rand -hex 32)"
  echo "CIVIC_EXPOSE_DEV_OTP=1" # drill only: lets this script sign up
} >staging.env
bash mysql/setup.sh

BASE=http://127.0.0.1:$PORT
api=$BASE/api/v1/civic/identity
post() { curl -sS --max-time 20 -H 'content-type: application/json' -d "$2" "$api$1"; }
signup() { local code; code=$(post /signup/request "{\"phone\":\"$1\"}" | sed -n 's/.*"dev_otp":"\([0-9]*\)".*/\1/p'); [ -n "$code" ] || fail "no sign-up code for $1"
  post /signup/verify "{\"phone\":\"$1\",\"otp\":\"$code\",\"pin\":\"583920\",\"consent_version\":\"v1\"}" | grep -q '"token"' || fail "sign-up failed for $1"; }
login() { post /login "{\"phone\":\"$1\",\"pin\":\"583920\"}" | grep -q '"token"' || fail "sign-in failed for $1"; echo "sign-in ok: ...${1: -4}"; }
sql() { local s=$1; shift; dc exec -T "$s" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -uroot -e "$1"' sh "$1" | tr -d '\r'; }
ready() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/readyz"; }
# /readyz polled while something else runs: says how long it did not answer 200
watch_start() { rm -f "$WORK/stop"; ( down=0 first="" last=""; while [ ! -e "$WORK/stop" ]; do if [ "$(ready)" != 200 ]; then last=$(now); [ -n "$first" ] || first=$last; down=$((down + 1)); fi; sleep 0.2 2>/dev/null || true; done
  if [ -z "$first" ]; then echo "/readyz never failed"; else awk -v a="$first" -v b="$last" -v n=$down 'BEGIN { printf "/readyz was not 200 for about %.1f s (%d failed polls)\n", b - a, n }'; fi ) >"$WORK/watch" & WATCH=$!; }
watch_stop() { : >"$WORK/stop"; wait $WATCH; cat "$WORK/watch"; }
step "the app on SQLite with one account"
dc up -d --wait app >/dev/null
signup +919000000001

in_env() { dc exec -T app sh -c 'env | grep -cE "^PP_DB_[A-Z_]+_PASSWORD=" || true' | tr -d '\r'; }
in_inspect() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(dc ps -q app)" | grep -cE '^PP_DB_[A-Z_]+_PASSWORD=' || true; }
pass_of() { sed -n "s/^$1=//p" mysql/secrets/users.env; }
in_file() { dc exec -T app sh -c 'cat "/var/lib/pulse/db-secrets/$1"' sh "$1"; }
accepts() { dc exec -T mysql sh -c 'read -r p; MYSQL_PWD="$p" mysql --protocol=TCP -h mysql -u"$1" -N -e "SELECT 1" >/dev/null 2>&1' sh "$1" <<<"$2"; }

step "switch with the passwords in staging.env (the default), then move them into files"
dc up -d --wait mysql >/dev/null
dc run --rm -T db-migrate >/dev/null; dc run --rm -T db-users >/dev/null
dc stop app >/dev/null
dc run --rm -T cutover window on; dc run --rm -T cutover prepare; dc run --rm -T cutover run --yes >/dev/null; dc run --rm -T cutover verify >/dev/null; dc run --rm -T cutover window off
bash mysql/switch.sh >"$WORK/switch.log" 2>&1 || { tail -30 "$WORK/switch.log"; fail "switch.sh"; }
login +919000000001
echo "default: $(in_env) password variables in the app's environment, $(in_inspect) in docker inspect"
[ "$(in_env)" = 5 ] || fail "expected the five passwords in the environment by default"
SECRET_FILES=1 bash mysql/switch.sh >"$WORK/switch.log" 2>&1 || { tail -30 "$WORK/switch.log"; fail "SECRET_FILES=1 switch.sh"; }
login +919000000001; signup +919000000002
echo "files: $(in_env) password variables in the app's environment, $(in_inspect) in docker inspect"
[ "$(in_env)" = 0 ] && [ "$(in_inspect)" = 0 ] || fail "a password is still in the environment"
! grep -qE '^PP_DB_[A-Z_]+_PASSWORD=' staging.env || fail "staging.env still holds a password"
dc exec -T app sh -c 'stat -c "%U %a %n" /var/lib/pulse/db-secrets/*' | tee "$WORK/stat"
[ "$(grep -c '^node 400 ' "$WORK/stat")" = 5 ] || fail "expected five files of the app's user, mode 400"
[ "$(in_file PP_DB_IDENTITY_PASSWORD)" = "$(pass_of PP_DB_IDENTITY_PASSWORD)" ] || fail "the file holds another password"
if bash mysql/switch.sh >/dev/null 2>"$WORK/refused"; then fail "switch.sh without SECRET_FILES=1 must refuse here"; fi
sed 's/^/refused without SECRET_FILES=1: /' "$WORK/refused"

step "rotation of a password kept in a file"
old=$(pass_of PP_DB_IDENTITY_PASSWORD)
watch_start; bash mysql/rotate-password.sh begin identity; watch_stop
new=$(pass_of PP_DB_IDENTITY_PASSWORD)
[ "$old" != "$new" ] && [ "$(in_file PP_DB_IDENTITY_PASSWORD)" = "$new" ] || fail "the file did not get the new password"
accepts pp_identity_app "$old" && accepts pp_identity_app "$new" || fail "old and new must both work between begin and finish"
login +919000000001
bash mysql/rotate-password.sh finish identity
if accepts pp_identity_app "$old"; then fail "the old password still works after finish"; fi
login +919000000001
for who in issues survey audit audit_redact; do
  bash mysql/rotate-password.sh begin "$who" >/dev/null 2>&1 || fail "rotate begin $who"
  bash mysql/rotate-password.sh finish "$who" >/dev/null || fail "rotate finish $who"
done
[ "$(ready)" = 200 ] || fail "not ready after rotating every app user"
old=$(pass_of PP_DB_IDENTITY_PASSWORD)
watch_start; bash mysql/rotate-password.sh leaked identity; watch_stop
if accepts pp_identity_app "$old"; then fail "the leaked password still works"; fi
login +919000000001
[ "$(in_env)" = 0 ] || fail "rotation put a password into the environment"
dc run --rm -T db-users >/dev/null; dc run --rm -T db-migrate >/dev/null; login +919000000001
echo "the users and migration jobs still run"

step "an ordinary deploy (the base compose file alone) keeps the files"
# without the database overlay, as app-deploy.sh starts the app
docker compose -p "$PROJECT" -f docker-compose.staging.yml up -d --force-recreate --wait app >"$WORK/recreate.log" 2>&1 || { tail -20 "$WORK/recreate.log"; fail "recreate"; }
login +919000000001; signup +919000000003

step "cutover back with the file settings still in staging.env"
dc stop app >/dev/null
dc run --rm -T cutover window on
dc run --rm -T cutover back --stores identity,issues,survey,audit --yes >/dev/null
sed -i -E '/^PP_(IDENTITY|ISSUES|SURVEY|AUDIT)_STORE=/d' staging.env
dc run --rm -T cutover window off
dc up -d --wait app >/dev/null
login +919000000001; login +919000000003
printf '\nDRILL PASSED (secret files)\n'
