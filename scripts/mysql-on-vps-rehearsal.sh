#!/usr/bin/env bash
# Rehearses docs/backend/MYSQL_ON_VPS.md on this machine, with the same compose files the server would use. Needs Docker, openssl, curl; port 3200 free.
#   bash scripts/mysql-on-vps-rehearsal.sh          KEEP=1 leaves the containers up
# Everything is throwaway and made up (its own project name, volumes and secrets in a temporary folder). Nothing leaves this machine.
set -euo pipefail
cd "$(dirname "$0")/.."
export APP_IMAGE="${APP_IMAGE:-people-pulse:mysql-rehearsal}"
WORK="$(mktemp -d)"
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'REHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
BASE=(docker compose -p pp-mysql-rehearsal -f docker-compose.staging.yml)
DB=("${BASE[@]}" -f docker-compose.mysql.staging.yml)
cleanup() {
  if [ "${KEEP:-0}" != 1 ]; then
    ( cd "$WORK/deploy" 2>/dev/null && "${DB[@]}" --profile job down -v --remove-orphans >/dev/null 2>&1 ) || true
    docker rm -f pp-mysql-rehearsal-restore >/dev/null 2>&1 || true
    rm -rf "$WORK"
  else echo "left running; files in $WORK/deploy"; fi
}
trap cleanup EXIT
docker info >/dev/null 2>&1 || fail "Docker is not running"

step "build the image"
docker build -q -t "$APP_IMAGE" . >/dev/null

mkdir -p "$WORK/deploy/mysql"
cp deploy/docker-compose.staging.yml deploy/docker-compose.mysql.staging.yml "$WORK/deploy/"
cp deploy/mysql/setup.sh deploy/mysql/dump.sh deploy/mysql/switch.sh "$WORK/deploy/mysql/"
cd "$WORK/deploy"
{ echo "APP_URL=http://127.0.0.1:3200"
  echo "CIVIC_DEV_MASTER_KEY=$(openssl rand -hex 32)"
  echo "CIVIC_BACKUP_KEY=$(openssl rand -hex 32)"
  echo "CIVIC_EXPOSE_DEV_OTP=1"   # rehearsal only: lets this script sign up; never on the server
} > staging.env

step "certificate and passwords"
bash mysql/setup.sh

api=http://127.0.0.1:3200/api/v1/civic/identity
post() { curl -sS --max-time 20 -H 'content-type: application/json' -d "$2" "$api$1"; }
signup() { # signup <phone>
  local code; code=$(post /signup/request "{\"phone\":\"$1\"}" | sed -n 's/.*"dev_otp":"\([0-9]*\)".*/\1/p')
  [ -n "$code" ] || fail "no sign-up code for $1"
  post /signup/verify "{\"phone\":\"$1\",\"otp\":\"$code\",\"pin\":\"583920\",\"consent_version\":\"v1\"}" | grep -q '"token"' || fail "sign-up failed for $1"
}
login() { post /login "{\"phone\":\"$1\",\"pin\":\"583920\"}" | grep -q '"token"' || fail "sign-in failed for $1"; }
sql() { "${DB[@]}" exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -N -uroot -e "$1"' sh "$1" | tr -d '\r'; }

step "the app as it runs today (SQLite), with one account on it"
"${BASE[@]}" up -d --wait app >/dev/null
signup +919000000001

step "MySQL, migration job, users"
"${DB[@]}" up -d --wait mysql >/dev/null
"${DB[@]}" run --rm -T db-migrate
"${DB[@]}" run --rm -T db-users
"${DB[@]}" run --rm -T db-users >/dev/null || fail "the users job is not safe to run twice"

step "stop the app, copy the four stores, verify"
"${BASE[@]}" stop app >/dev/null
"${DB[@]}" run --rm -T cutover window on
"${DB[@]}" run --rm -T cutover prepare
"${DB[@]}" run --rm -T cutover plan --no-digest
"${DB[@]}" run --rm -T cutover run --yes
"${DB[@]}" run --rm -T cutover verify
"${DB[@]}" run --rm -T cutover window off
before=$(sql "SELECT COUNT(*) FROM pp_audit.audit_log")
[ "$before" -ge 1 ] || fail "no audit rows were copied"

rows() { sql "SELECT COUNT(*) FROM pp_audit.audit_log"; }

step "switch the four stores to MySQL"
DC="${DB[*]}" bash mysql/switch.sh >/dev/null
login +919000000001
signup +919000000002
after=$(rows)
echo "audit rows in MySQL: $before copied, $after after one sign-in and one sign-up"
[ "$after" -gt "$before" ] || fail "new audit entries did not reach MySQL"
for u in pp_audit_app pp_identity_app; do
  [ "$(sql "SELECT COUNT(*) FROM information_schema.processlist WHERE user='$u'")" -ge 1 ] || fail "the app is not connected as $u"
done
[ "$(sql "SELECT COUNT(*) FROM pp_identity.persons")" -ge 2 ] || fail "the account made after the switch is not in MySQL"

step "an ordinary redeploy (the staging compose file alone) stays on MySQL"
"${BASE[@]}" up -d --wait --force-recreate app >/dev/null 2>&1
login +919000000001
[ "$(rows)" -gt "$after" ] || fail "after the redeploy new entries did not reach MySQL"

step "dropping the setting is refused"
cp staging.env staging.env.on
sed -i '/^PP_IDENTITY_STORE=/d' staging.env
"${BASE[@]}" up -d --force-recreate app >/dev/null 2>&1
sleep 15
curl -sf --max-time 5 http://127.0.0.1:3200/healthz >/dev/null && fail "the app started on the frozen SQLite audit file"
"${BASE[@]}" logs app 2>&1 | grep -m1 "identity store was moved" || fail "the store guard gave no reason in the log"
cp staging.env.on staging.env
"${BASE[@]}" up -d --wait --force-recreate app >/dev/null 2>&1

step "the copy tool refuses to touch the live databases"
if "${DB[@]}" run --rm -T cutover wipe --confirm pp_identity,pp_issues,pp_survey,pp_audit >wipe.log 2>&1; then fail "wipe ran against the live databases"; fi
grep -m1 "refused" wipe.log || { cat wipe.log; fail "wipe failed for another reason"; }

step "encrypted dump, restored into a second empty server"
DC="${DB[*]}" bash mysql/dump.sh >/dev/null
dump=$(ls mysql/dumps/*.enc)
MSYS_NO_PATHCONV=1 docker run -d --name pp-mysql-rehearsal-restore -e MYSQL_ROOT_PASSWORD=restore-only --tmpfs /var/lib/mysql mysql:8.4 --performance-schema=OFF --log-bin-trust-function-creators=ON >/dev/null
rsql() { docker exec -i -e MYSQL_PWD=restore-only pp-mysql-rehearsal-restore mysql -h127.0.0.1 --protocol=TCP -uroot "$@"; }
for i in $(seq 1 60); do rsql -e "SELECT 1" >/dev/null 2>&1 && break; sleep 2; [ "$i" = 60 ] && fail "the restore server did not start"; done
openssl enc -d -aes-256-cbc -pbkdf2 -pass file:mysql/secrets/backup.key -in "$dump" | gunzip | rsql
want=$(sql "SELECT COUNT(*) FROM pp_audit.audit_log"); got=$(rsql -N -e "SELECT COUNT(*) FROM pp_audit.audit_log" | tr -d '\r')
triggers="SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema LIKE 'pp%'"
[ "$(sql "$triggers")" = "$(rsql -N -e "$triggers" | tr -d '\r')" ] || fail "the restored triggers differ"
echo "audit rows: $want live, $got restored"
[ "$want" = "$got" ] || fail "the restored audit log differs"

step "memory in use"
docker stats --no-stream --format '{{.Name}}  {{.MemUsage}}' | grep pp-mysql-rehearsal

printf '\nREHEARSAL PASSED\n'
