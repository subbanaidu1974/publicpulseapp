#!/usr/bin/env bash
# Rehearses the database procedures of docs/RUNBOOK.md on THIS machine, with the staging compose files and the scripts of deploy/mysql
# (S-272, S-273, S-276). Everything is throwaway: its own compose project, volumes, certificates and passwords in a temporary folder, removed
# at the end. It never talks to a server and pulls nothing: APP_IMAGE must be an app image already built here, mysql:8.4 must be present.
#   APP_IMAGE=people-pulse:<commit> bash deploy/mysql/drills/rehearse.sh main       rotation, leak, CA, restore after server loss,
#                                                                                   cutover back, switch again, replica failover
#   APP_IMAGE=people-pulse:<commit> bash deploy/mysql/drills/rehearse.sh separate   audit and identity on database servers of their own,
#                                                                                   passwords from mounted files, backup of each server
#   APP_IMAGE=people-pulse:<commit> bash deploy/mysql/drills/rehearse.sh pitr       dump, logs shipped on the real 4 minute interval, the
#                                                                                   server lost just before the next run, and the restore from
#                                                                                   the copies only: what was lost, and how long it took (D6)
# Env: DRILL_RECORD_DIR (pitr: a folder; the timed result is written there as a record headed SIMULATED), DRILL_S3=1 (pitr: the second place is an
# S3-compatible store reached by mysql/copy-hook-s3.sh and fetched back by s3-fetch.sh, from the S3_COPY_* settings; for a MinIO on THIS machine that
# proves the scripts and is not an off-server copy), DRILL_SHIP_SECONDS (pitr: seconds between log runs, default 240), DRILL_PORT (app, default 3205), DRILL_ROWS (rows added to each database before the timed restore, default 100000), KEEP=1.
# The server and the users job of this checkout are built here (npx esbuild) and mounted over the image's copies; DRILL_SERVER_SRC names
# another source tree for the server.
set -euo pipefail
MODE=${1:-main}
[[ $MODE = main || $MODE = separate || $MODE = pitr ]] || { echo "usage: rehearse.sh main|separate|pitr" >&2; exit 1; }
: "${APP_IMAGE:?name an app image that is already on this machine}"
export APP_IMAGE
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PORT=${DRILL_PORT:-3205}
ROWS=${DRILL_ROWS:-100000}
PROJECT=${DRILL_PROJECT:-pp-dbdrill}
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

mkdir -p "$D/mysql" "$WORK/bundle"
bundle_of() { ( cd "$1" && npx --no-install esbuild "$2" --bundle --platform=node --format=cjs --packages=external --log-level=error --outfile="$WORK/bundle/$(basename "${2%.ts}").cjs" ); }
for s in scripts/mysql-users.ts scripts/db-migrate.ts scripts/cutover.ts; do bundle_of "$REPO" "$s"; done
bundle_of "${DRILL_SERVER_SRC:-$REPO}" server.ts
cp "$REPO/deploy/docker-compose.mysql.staging.yml" "$D/"
sed "s/127\.0\.0\.1:3200:3000/127.0.0.1:$PORT:3000/" "$REPO/deploy/docker-compose.staging.yml" >"$D/docker-compose.staging.yml"
cp "$REPO"/deploy/mysql/*.sh "$REPO"/deploy/mysql/*.mjs "$D/mysql/"
bundle=$WORK/bundle
if command -v cygpath >/dev/null; then # Git Bash on Windows: keep the paths inside containers as they are
  bundle=$(cygpath -m "$bundle"); export MSYS2_ARG_CONV_EXCL='app:;/var/lib/pulse;/run/secrets;/certs;/app/'
fi

# the extra database servers: the same settings as "mysql" in the overlay, their own volume and certificate
server() { # server <name> <server-id>
  cat <<YML
  $1:
    image: mysql:8.4
    command: [--ssl-ca=/certs/ca.pem, --ssl-cert=/certs/server.pem, --ssl-key=/certs/server.key, --require_secure_transport=ON, --server-id=$2,
      --innodb-buffer-pool-size=256M, --performance-schema=OFF, --max-connections=60, --log-bin-trust-function-creators=ON]
    env_file: [./mysql/secrets/root.env]
    volumes: ["$1:/var/lib/mysql", "./mysql/secrets/certs-$1:/certs:ro", "./mysql/secrets/init:/docker-entrypoint-initdb.d:ro"]
    mem_limit: 768m
    healthcheck:
      test: ["CMD-SHELL", "MYSQL_PWD=\"\$\$MYSQL_ROOT_PASSWORD\" mysqladmin ping -h 127.0.0.1 --protocol=TCP -uroot --ssl-mode=REQUIRED"]
      interval: 5s
      timeout: 5s
      retries: 60
YML
}
case $MODE in separate) EXTRA="mysql-audit mysql-identity" ;; main) EXTRA=mysql-replica ;; *) EXTRA="" ;; esac
{
  echo "services:"
  id=2; for s in $EXTRA; do server "$s" $id; id=$((id + 1)); done
  # an overlay's volumes are added to the service's own
  for pair in db-users:mysql-users db-migrate:db-migrate cutover:cutover; do
    echo "  ${pair%:*}:"
    echo "    volumes: ['$bundle/${pair#*:}.cjs:/app/dist/scripts/${pair#*:}.cjs:ro']"
  done
  echo "  app:"
  if [ "$MODE" = separate ]; then
    echo "    volumes: ['$bundle/server.cjs:/app/dist/server.cjs:ro', './mysql/secrets/mounted:/run/secrets:ro']"
  else
    echo "    volumes: ['$bundle/server.cjs:/app/dist/server.cjs:ro']"
  fi
  [ -z "$EXTRA" ] || { echo "volumes:"; for s in $EXTRA; do echo "  $s:"; done; }
} >"$D/docker-compose.drill.yml"

cd "$D"
# the scripts of deploy/mysql read DC, a string
export DC="docker compose -p $PROJECT -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml -f docker-compose.drill.yml"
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
for s in $EXTRA; do
  names="$s"; [ "$MODE" != main ] || names="mysql-replica"
  bash mysql/server-cert.sh "mysql/secrets/certs-$s" $names
done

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
# one line per table: name and checksum
checksums() { local s=$1 t; for t in $(sql "$s" "SELECT CONCAT(table_schema,'.',table_name) FROM information_schema.tables WHERE table_schema LIKE 'pp\\_%' AND table_type='BASE TABLE' ORDER BY 1"); do sql "$s" "CHECKSUM TABLE $t" | tr '\t' ' '; done; }

step "the app on SQLite with one account"
dc up -d --wait app >/dev/null
signup +919000000001

if [ "$MODE" = separate ]; then
  step "audit and identity on database servers of their own: migrate, users and grants per server"
  dc up -d --wait mysql mysql-audit mysql-identity >/dev/null
  U=mysql://pp_migrate@
  dc run --rm -T db-migrate node dist/scripts/db-migrate.cjs --only issues,survey
  dc run --rm -T -e PP_MIGRATE_AUDIT_URL=${U}mysql-audit:3306/pp_audit db-migrate node dist/scripts/db-migrate.cjs --only audit
  dc run --rm -T -e PP_MIGRATE_IDENTITY_URL=${U}mysql-identity:3306/pp_identity db-migrate node dist/scripts/db-migrate.cjs --only identity
  dc run --rm -T -e PP_SETUP_STORES=issues,survey db-users
  dc run --rm -T -e PP_SETUP_STORES=audit -e PP_SETUP_URL=mysql://root@mysql-audit:3306/mysql db-users
  dc run --rm -T -e PP_SETUP_STORES=identity -e PP_SETUP_URL=mysql://root@mysql-identity:3306/mysql db-users

  step "copy the stores (app stopped)"
  dc stop app >/dev/null
  cut=(run --rm -T -e PP_DB_AUDIT_URL=${U}mysql-audit:3306/pp_audit -e PP_DB_IDENTITY_URL=${U}mysql-identity:3306/pp_identity cutover)
  dc "${cut[@]}" window on; dc "${cut[@]}" prepare; dc "${cut[@]}" run --yes; dc "${cut[@]}" verify; dc "${cut[@]}" window off

  step "settings: passwords of identity and audit from mounted files, the others from staging.env"
  mkdir -p mysql/secrets/mounted
  for n in IDENTITY AUDIT AUDIT_REDACT; do sed -n "s/^PP_DB_${n}_PASSWORD=//p" mysql/secrets/app.env >"mysql/secrets/mounted/$n"; done
  chmod 755 mysql/secrets/mounted; chmod 644 mysql/secrets/mounted/*
  dc cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
  { echo "PP_DB_TLS_CA=/var/lib/pulse/db-ca.pem"; echo "PP_AUDIT_CUTOVER_MARKER=/var/lib/pulse/audit-cutover.json"; echo "PP_AUDIT_STORE=data"
    echo "PP_DB_AUDIT_URL=mysql://pp_audit_app@mysql-audit:3306/pp_audit"; echo "PP_DB_AUDIT_REDACT_URL=mysql://pp_audit_redact@mysql-audit:3306/pp_audit"
    for n in IDENTITY AUDIT AUDIT_REDACT; do echo "PP_DB_${n}_PASSWORD_FILE=/run/secrets/$n"; done
    for s in IDENTITY ISSUES SURVEY; do echo "PP_${s}_STORE=data"; done
    echo "PP_DB_IDENTITY_URL=mysql://pp_identity_app@mysql-identity:3306/pp_identity"
    for s in issues survey; do echo "PP_DB_${s^^}_URL=mysql://pp_${s}_app@mysql:3306/pp_$s"; done
    grep -E '^PP_DB_(ISSUES|SURVEY)_PASSWORD=' mysql/secrets/app.env
  } >>staging.env
  dc up -d --wait app >/dev/null
  login +919000000001; signup +919000000002
  echo "accounts: $(sql mysql-identity 'SELECT COUNT(*) FROM pp_identity.persons') on mysql-identity, $(sql mysql 'SELECT COUNT(*) FROM pp_identity.persons' 2>/dev/null || echo 'no table') on mysql"
  echo "audit rows: $(sql mysql-audit 'SELECT COUNT(*) FROM pp_audit.audit_log') on mysql-audit"
  dc exec -T app sh -c 'env | grep -cE "^PP_DB_(IDENTITY|AUDIT|AUDIT_REDACT)_PASSWORD=" || true' | sed 's/^/password variables of identity and audit in the app process environment: /'
  for pair in "mysql-identity pp_identity_app" "mysql-audit pp_audit_app" "mysql pp_issues_app"; do
    read -r s u <<<"$pair"; echo "$s: $(sql "$s" "SELECT COUNT(*) FROM information_schema.processlist WHERE user='$u'") connection(s) of $u"; done

  step "backup: one dump per server"
  DUMP_DATABASES="pp_issues pp_survey" bash mysql/dump.sh dumps-main
  DUMP_SERVICE=mysql-audit DUMP_DATABASES=pp_audit bash mysql/dump.sh dumps-audit
  DUMP_SERVICE=mysql-identity DUMP_DATABASES=pp_identity bash mysql/dump.sh dumps-identity
  printf '\nDRILL PASSED (separate)\n'
  exit 0
fi

step "switch the four stores to MySQL (the steps of MYSQL_ON_VPS.md)"
dc up -d --wait mysql >/dev/null
dc run --rm -T db-migrate
dc run --rm -T db-users
switch_over() {
  dc stop app >/dev/null
  dc run --rm -T cutover window on; dc run --rm -T cutover prepare; dc run --rm -T cutover plan --no-digest
  dc run --rm -T cutover run --yes; dc run --rm -T cutover verify; dc run --rm -T cutover window off
  bash mysql/switch.sh >"$WORK/switch.log" 2>&1 || { tail -30 "$WORK/switch.log"; fail "switch.sh"; }
}
switch_over
login +919000000001; signup +919000000002

if [ "$MODE" = pitr ]; then
  SHIP=${DRILL_SHIP_SECONDS:-240}
  OFF=$WORK/offsite
  mkdir -p "$OFF"
  if [ -n "${DRILL_S3:-}" ]; then
    : "${S3_COPY_ENDPOINT:?DRILL_S3 needs the S3_COPY_* settings}"
    export S3_COPY_ENDPOINT S3_COPY_BUCKET S3_COPY_PREFIX S3_COPY_REGION S3_COPY_ACCESS_KEY S3_COPY_SECRET_KEY S3_COPY_ACCESS_KEY_FILE S3_COPY_SECRET_KEY_FILE
    export BACKUP_COPY_HOOK=$REPO/deploy/mysql/copy-hook-s3.sh
    PLACE=minio
  else
    printf '#!/usr/bin/env bash\ncp "$1" "%s/"\n' "$OFF" >"$WORK/copy-hook.sh"
    chmod +x "$WORK/copy-hook.sh"
    export BACKUP_COPY_HOOK=$WORK/copy-hook.sh
    PLACE=local-folder
  fi
  step "$ROWS added rows per database, a heartbeat table, rows an accident will delete"
  for s in identity issues survey audit; do
    sql mysql "SET SESSION cte_max_recursion_depth = 10000000; CREATE TABLE pp_$s.drill_pad (id INT PRIMARY KEY, body VARCHAR(600)) ENGINE=InnoDB; INSERT INTO pp_$s.drill_pad WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < $ROWS) SELECT i, REPEAT(SHA2(i, 512), 4) FROM n"
  done
  sql mysql "CREATE TABLE pp_identity.drill_beat (id INT AUTO_INCREMENT PRIMARY KEY, t DATETIME(6) NOT NULL) ENGINE=InnoDB; CREATE TABLE pp_identity.drill_keep (id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO pp_identity.drill_keep VALUES (1), (2), (3)"
  step "dump and app volume, copied off the server"
  bash mysql/app-volume.sh save "$OFF" >/dev/null
  [ -z "${DRILL_S3:-}" ] || "$BACKUP_COPY_HOOK" "$OFF"/pp-app-*.tar.gz.enc
  t=$(now); bash mysql/backup-run.sh; echo "scheduled backup run: $(since "$t") s"
  ( while [ ! -e "$WORK/stop-beat" ]; do sql mysql "INSERT INTO pp_identity.drill_beat (t) VALUES (UTC_TIMESTAMP(6))" >/dev/null 2>&1 || true; sleep 1; done ) &
  BEAT=$!
  step "writing, with the logs shipped every $SHIP s"
  t0=$(date +%s)
  wait_until() { while [ "$(date +%s)" -lt "$1" ]; do sleep 2; done; }
  signup +919000000003
  wait_until $((t0 + SHIP)); bash mysql/binlog-ship.sh
  signup +919000000004
  sleep 5
  GOOD=$(sql mysql "SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ')")
  sleep 5
  sql mysql "DELETE FROM pp_identity.drill_keep" >/dev/null
  echo "the accident: drill_keep emptied just after $GOOD"
  wait_until $((t0 + 2 * SHIP)); bash mysql/binlog-ship.sh
  signup +919000000005
  wait_until $((t0 + 3 * SHIP - 8))
  step "the server is lost just before the next log run"
  LOST_AT=$(sql mysql "SELECT UTC_TIMESTAMP(6)")
  T0=$(now)
  docker kill "$(dc ps -q mysql)" "$(dc ps -q app)" >/dev/null
  : >"$WORK/stop-beat"; wait $BEAT
  dc down >/dev/null 2>&1
  docker volume rm "${PROJECT}_pulse-mysql" "${PROJECT}_pulse-data" >/dev/null
  rm -rf mysql/dumps mysql/binlogs # the copies on the lost server
  if [ -n "${DRILL_S3:-}" ]; then
    rm -rf "$OFF"; mkdir -p "$OFF" # the only copies left are in the bucket: fetch them (part of the recovery time)
    t=$(now); bash "$REPO/deploy/mysql/drills/s3-fetch.sh" "$OFF"; echo "fetched from the bucket: $(since "$t") s"
  fi
  restore_to() { # restore_to <until>
    dc up -d --wait mysql >/dev/null
    bash mysql/pitr.sh "$OFF"/pp-2*.sql.gz.enc "$OFF" "$1"
    dc run --rm -T db-users >/dev/null
  }
  step "restore to the latest shipped change"
  restore_to latest
  bash mysql/app-volume.sh load "$OFF"/pp-app-*.tar.gz.enc
  dc up -d --wait app >/dev/null
  login +919000000004
  [ "$(ready)" = 200 ] || fail "not ready after the restore"
  rto=$(since "$T0")
  lost=$(sql mysql "SELECT ROUND(TIMESTAMPDIFF(MICROSECOND, MAX(t), '$LOST_AT') / 1000000, 1) FROM pp_identity.drill_beat")
  echo "D6 MEASURED: lost the last $lost s of changes (target 300), recovered in $rto s (target 3600)"
  [ "$(sql mysql 'SELECT COUNT(*) FROM pp_identity.drill_keep')" = 0 ] || fail "latest must include the accident"
  if [ -n "${DRILL_RECORD_DIR:-}" ]; then
    node "$REPO/deploy/mysql/drills/drill-record.mjs" "$DRILL_RECORD_DIR" "$lost" "$rto" "$PLACE" "$SHIP" "$ROWS"
  fi
  awk -v l="$lost" -v r="$rto" 'BEGIN { exit !(l <= 300 && r <= 3600) }' || fail "D6 is not met"
  step "restore to just before the accident"
  dc down >/dev/null 2>&1
  docker volume rm "${PROJECT}_pulse-mysql" >/dev/null
  restore_to "$GOOD"
  [ "$(sql mysql 'SELECT COUNT(*) FROM pp_identity.drill_keep')" = 3 ] || fail "the rows of before the accident are not back"
  after=$(sql mysql "SELECT COUNT(*) FROM pp_identity.drill_beat WHERE t > STR_TO_DATE('$GOOD', '%Y-%m-%dT%H:%i:%s.%fZ')")
  gap=$(sql mysql "SELECT ROUND(TIMESTAMPDIFF(MICROSECOND, MAX(t), STR_TO_DATE('$GOOD', '%Y-%m-%dT%H:%i:%s.%fZ')) / 1000000, 1) FROM pp_identity.drill_beat")
  [ "$after" = 0 ] || fail "$after changes from after the chosen moment were replayed"
  echo "up to $GOOD: the deleted rows are back, nothing later is there, the last heartbeat is $gap s before it"
  printf '\nDRILL PASSED (pitr)\n'
  exit 0
fi

step "database password rotation, identity user, /readyz polled"
old=$(sed -n 's/^PP_DB_IDENTITY_PASSWORD=//p' mysql/secrets/users.env)
as_identity() { dc exec -T mysql sh -c 'read -r p; MYSQL_PWD="$p" mysql --protocol=TCP -h mysql -upp_identity_app -N -e "SELECT 1" pp_identity >/dev/null 2>&1' <<<"$1"; }
watch_start; bash mysql/rotate-password.sh begin identity; watch_stop
new=$(sed -n 's/^PP_DB_IDENTITY_PASSWORD=//p' mysql/secrets/users.env)
[ "$old" != "$new" ] || fail "the password did not change"
as_identity "$old" || fail "the old password must still work between begin and finish"
as_identity "$new" || fail "the new password does not work"
echo "between begin and finish: old and new password both accepted"
login +919000000001
if bash mysql/rotate-password.sh begin identity 2>/dev/null; then fail "a second begin must be refused"; fi
bash mysql/rotate-password.sh finish identity
if as_identity "$old"; then fail "the old password still works after finish"; fi
as_identity "$new" || fail "the new password stopped working"
login +919000000001
dc run --rm -T db-users >/dev/null && login +919000000001 && echo "the db-users job after a rotation keeps the new passwords"
for who in issues survey audit audit_redact audit_verify migrate; do
  bash mysql/rotate-password.sh begin "$who" >/dev/null 2>&1 || fail "rotate begin $who"
  bash mysql/rotate-password.sh finish "$who" >/dev/null || fail "rotate finish $who"
done
[ "$(ready)" = 200 ] || fail "not ready after rotating every user"
dc run --rm -T db-migrate >/dev/null || fail "the migration job cannot sign in after rotating its password"
grep -qF "'$(sed -n 's/^PP_MIGRATE_AUDIT_PASSWORD=//p' mysql/secrets/jobs.env)'" mysql/secrets/init/init.sql || fail "a rebuilt server would get the old migration password"
echo "rotated and finished: issues survey audit audit_redact audit_verify migrate; app ready, migration job signs in"

step "a leaked password: the old one stops at once, its sessions are ended"
old=$(sed -n 's/^PP_DB_IDENTITY_PASSWORD=//p' mysql/secrets/users.env)
watch_start; t=$(now); bash mysql/rotate-password.sh leaked identity; echo "contained in $(since "$t") s"; watch_stop
if as_identity "$old"; then fail "the leaked password still works"; fi
login +919000000001

step "certificate authority rotation"
cp mysql/secrets/certs/ca.pem "$WORK/first-ca.pem"
watch_start; bash mysql/rotate-ca.sh prepare >/dev/null 2>&1 || fail "rotate-ca prepare"; watch_stop; login +919000000001
watch_start; bash mysql/rotate-ca.sh switch 2>/dev/null || fail "rotate-ca switch"; watch_stop; login +919000000001
watch_start; bash mysql/rotate-ca.sh finish >/dev/null 2>&1 || fail "rotate-ca finish"; watch_stop; login +919000000001
if dc exec -T mysql sh -c 'cat >/tmp/first-ca.pem; MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --protocol=TCP -h mysql --ssl-mode=VERIFY_CA --ssl-ca=/tmp/first-ca.pem -e "SELECT 1" >/dev/null 2>&1' <"$WORK/first-ca.pem"; then fail "the first authority still verifies the server"; fi
echo "the first authority no longer verifies the server"
# the replica's certificate was signed by the first authority: sign it again
bash mysql/server-cert.sh mysql/secrets/certs-mysql-replica mysql-replica >/dev/null

step "timed restore of all four stores after losing the server (both volumes), $ROWS added rows per database"
for s in identity issues survey audit; do
  sql mysql "SET SESSION cte_max_recursion_depth = 10000000; CREATE TABLE pp_$s.drill_pad (id INT PRIMARY KEY, body VARCHAR(600)) ENGINE=InnoDB; INSERT INTO pp_$s.drill_pad WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < $ROWS) SELECT i, REPEAT(SHA2(i, 512), 4) FROM n"
done
t=$(now); VOL=$(bash mysql/app-volume.sh save "$WORK/offsite" 2>/dev/null); echo "app volume copied: $(since "$t") s, $(wc -c <"$VOL" | tr -d ' ') bytes"
dc stop app >/dev/null
checksums mysql >"$WORK/before.sum" # with the app stopped: nothing writes until the dump is made
t=$(now); DUMP=$(bash mysql/dump.sh dumps); echo "dump of $(wc -l <"$WORK/before.sum") tables: $(since "$t") s, $(wc -c <"$DUMP" | tr -d ' ') bytes encrypted"
cp "$DUMP" "$WORK/offsite.enc"
dc down >/dev/null 2>&1
docker volume ls -q | grep -E "^${PROJECT}_pulse-(mysql|data)$" | xargs -r docker volume rm >/dev/null
[ -z "$(docker volume ls -q | grep -E "^${PROJECT}_pulse-(mysql|data)$")" ] || fail "the volumes were not removed"
T0=$(now)
t=$(now); dc up -d --wait mysql >/dev/null; echo "new empty MySQL: $(since "$t") s"
bash mysql/restore.sh "$WORK/offsite.enc"
t=$(now); dc run --rm -T db-users; echo "users and grants: $(since "$t") s"
checksums mysql >"$WORK/after.sum"
diff "$WORK/before.sum" "$WORK/after.sum" || fail "restored tables differ"
echo "all $(wc -l <"$WORK/after.sum") tables have the checksum they had"
bash mysql/app-volume.sh load "$VOL"
dc up -d --wait app >/dev/null
login +919000000001; login +919000000002
[ "$(ready)" = 200 ] || fail "not ready after the restore"
echo "RECOVERY, from empty volumes to a signed-in user: $(since "$T0") s"

step "the same without a copy of the app volume (the fallback)"
dc down >/dev/null 2>&1
docker volume rm "${PROJECT}_pulse-data" >/dev/null
dc up -d --wait mysql >/dev/null
dc create app >/dev/null 2>&1
dc cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
dc start app >/dev/null; sleep 15
[ "$(ready)" != 200 ] || fail "expected a refusal: the new app volume has no record of the switch"
echo "first start on an empty app volume is refused:"; dc logs app 2>&1 | grep -m1 -o "store switch refused.\{0,160\}"
dc stop app >/dev/null
# the record of the switch the lost volume held: which stores were switched (store name -> time)
dc run --rm -T --no-deps --entrypoint sh app -c 'd=$(date -u +%Y-%m-%dT%H:%M:%SZ); printf "{\"identity\":\"%s\",\"issues\":\"%s\",\"survey\":\"%s\"}\n" "$d" "$d" "$d" > /var/lib/pulse/store-cutover.json'
dc start app >/dev/null; sleep 20
if [ "$(ready)" = 200 ]; then
  login +919000000001
  echo "fallback: with the record written, the app starts and accounts sign in; what was only in the volume (content, history) is empty"
else
  echo "fallback: NOT enough on this code:"; dc logs app 2>&1 | grep -o "store switch refused.\{0,160\}" | tail -n 1
fi
# back to the volume with its copy for the remaining steps
dc down >/dev/null 2>&1
docker volume rm "${PROJECT}_pulse-data" >/dev/null
dc up -d --wait mysql >/dev/null
dc create app >/dev/null 2>&1
dc cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
bash mysql/app-volume.sh load "$VOL"
dc up -d --wait app >/dev/null
login +919000000001
for s in identity issues survey audit; do sql mysql "DROP TABLE pp_$s.drill_pad"; done

step "cutover back to SQLite"
signup +919000000003
t=$(now)
dc stop app >/dev/null
dc run --rm -T cutover window on
dc run --rm -T cutover back --stores identity,issues,survey,audit --yes
sed -i -E '/^PP_(IDENTITY|ISSUES|SURVEY|AUDIT)_STORE=/d' staging.env
dc run --rm -T cutover window off
dc up -d --wait app >/dev/null
echo "back on SQLite in $(since "$t") s"
login +919000000001; login +919000000003; signup +919000000004

step "switch again (the databases emptied first)"
dc stop app >/dev/null
dc run --rm -T cutover window on
dc run --rm -T cutover wipe --confirm pp_identity,pp_issues,pp_survey,pp_audit
switch_over
login +919000000004

step "failover to a replica"
repl=$(openssl rand -hex 16) # MySQL allows a replication password of at most 32 characters
sql mysql "CREATE USER 'pp_repl'@'%' IDENTIFIED BY '$repl' REQUIRE SSL; GRANT REPLICATION SLAVE ON *.* TO 'pp_repl'@'%'"
dc up -d --wait mysql-replica >/dev/null
rsql() { sql mysql-replica "$1"; }
rsql "CHANGE REPLICATION SOURCE TO SOURCE_HOST='mysql', SOURCE_USER='pp_repl', SOURCE_PASSWORD='$repl', SOURCE_SSL=1, SOURCE_SSL_CA='/certs/ca.pem', SOURCE_SSL_VERIFY_SERVER_CERT=1"
# the seed carries the position to replicate from; the sed is the one of dump.sh
dc exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --source-data=1 --routines --triggers --databases pp_identity pp_issues pp_survey pp_audit' \
  | sed 's|;\( *\*/;;\)$|\1|' | dc exec -T mysql-replica sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot'
dc run --rm -T -e PP_SETUP_URL=mysql://root@mysql-replica:3306/mysql db-users
rsql "START REPLICA; SET PERSIST super_read_only = ON"
signup +919000000005
status() { dc exec -T mysql-replica sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -e "SHOW REPLICA STATUS\G"' | tr -d '\r'; }
sleep 3
status | grep -E "Replica_IO_Running:|Replica_SQL_Running:|Seconds_Behind_Source:|Last_(IO|SQL)_Error:"
persons=$(sql mysql "SELECT COUNT(*) FROM pp_identity.persons")
[ "$(rsql "SELECT COUNT(*) FROM pp_identity.persons")" = "$persons" ] || fail "the replica did not catch up"
docker kill "$(dc ps -q mysql)" >/dev/null
T0=$(now)
echo "primary killed; /readyz now: $(ready)"
# apply what was received, then promote
rsql "STOP REPLICA IO_THREAD"
for i in $(seq 1 60); do status | grep -q "has read all relay log" && break; sleep 1; [ "$i" = 60 ] && fail "the replica did not finish applying"; done
rsql "STOP REPLICA; RESET REPLICA ALL; RESET PERSIST super_read_only; SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF"
sed -i -E '/^PP_DB_[A-Z_]+_URL=/s/@mysql:3306/@mysql-replica:3306/' staging.env
dc up -d --wait --no-deps app >/dev/null
login +919000000005
signup +919000000006
echo "FAILOVER, from the primary killed to a signed-in user on the replica: $(since "$T0") s; accounts before: $persons, now: $(rsql 'SELECT COUNT(*) FROM pp_identity.persons')"

step "backup of the promoted server"
DUMP_SERVICE=mysql-replica bash mysql/dump.sh dumps-after

printf '\nDRILL PASSED (main)\n'
