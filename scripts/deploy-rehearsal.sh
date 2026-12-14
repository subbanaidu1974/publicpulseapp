#!/usr/bin/env bash
# Rolling-deploy and rollback rehearsal on this machine (S-275). Needs Docker (with the compose plugin), openssl, curl and node.
#   bash scripts/deploy-rehearsal.sh            build two releases, run three servers on MySQL, roll to v2, roll back to v1
#   KEEP=1 bash scripts/deploy-rehearsal.sh     leave the containers up afterwards (docker compose -p pp-rehearsal down -v to remove)
#   REHEARSAL_BASE_IMAGE=people-pulse:<tag>     do not run npm in a container: build the bundles here (npm run build) and lay them over an
#                                               image of the same package-lock.json (no download)
# It creates a throwaway MySQL with its own certificate and runs, with three app servers behind nginx:
#   - the migration job over TLS (twice at once, to show the lock) and the users job;
#   - one server on SQLite, then the copy of its stores to MySQL (the cutover tool), then THREE servers with every store on MySQL;
#   - checks that a session and an Idempotency-Key work whichever server answers, and the shared limits (scripts/load/shared-limits.ts);
#   - release v2, which carries one schema upgrade: the migration job under traffic, a rolling update, a rollback, with probes through the
#     proxy the whole time (any answer that is not 200 fails the rehearsal).
# Nothing leaves this machine and nothing in it is a real secret. Exit 0 only when every step passed.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
PORT="${REHEARSAL_PORT:-18080}"
WORK="$(mktemp -d)"; export REHEARSAL_DIR="$WORK" REHEARSAL_PORT="$PORT"
V2="$ROOT/.rehearsal-v2" # inside the repository so that it finds node_modules
DC=(docker compose -f deploy/docker-compose.rehearsal.yml)
url="http://127.0.0.1:$PORT"
UPGRADE=rehearsal_001_note # v2 adds one nullable column to the issues store
PROBE_PIDS=()
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'REHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  local rc=$? p
  for p in "${PROBE_PIDS[@]:-}"; do [ -z "$p" ] || kill "$p" 2>/dev/null || true; done
  if [ "$rc" != 0 ]; then for p in app1 app2 app3; do echo "--- last lines of $p"; "${DC[@]}" logs --tail 15 "$p" 2>/dev/null || true; done; fi
  if [ "${KEEP:-0}" != 1 ]; then "${DC[@]}" --profile job down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$WORK" "$V2"; else echo "left running; files in $WORK"; fi
}
trap cleanup EXIT

command -v docker >/dev/null && docker info >/dev/null 2>&1 || fail "Docker is not available"
for t in openssl curl node; do command -v "$t" >/dev/null || fail "$t is not available"; done

step "certificates (a throwaway CA and a server certificate naming the host \"mysql\") and made-up passwords"
mkdir -p "$WORK/certs"
( cd "$WORK/certs"
  export MSYS_NO_PATHCONV=1
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=pp-rehearsal-ca" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=mysql" 2>/dev/null
  printf 'subjectAltName=DNS:mysql\n' > san.ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days 2 -extfile san.ext 2>/dev/null
  chmod 644 server.key ca.pem server.pem )
export R_APP_PW="$(openssl rand -hex 24)" R_MASTER_KEY="$(openssl rand -hex 32)"
{ for d in identity issues survey audit shared content idempotency; do echo "CREATE DATABASE pp_$d;"; done
  echo "CREATE USER 'pp_ops_app'@'%' IDENTIFIED BY '$R_APP_PW' REQUIRE SSL;"
  for d in shared content idempotency; do echo "GRANT ALL PRIVILEGES ON \`pp\\_$d\`.* TO 'pp_ops_app'@'%';"; done
} > "$WORK/init.sql"
chmod 644 "$WORK/init.sql"

build() { # build <source folder> <tag>
  if [ -n "${REHEARSAL_BASE_IMAGE:-}" ]; then
    ( cd "$1" && npm run build > "$WORK/build-$2.log" 2>&1 ) || { tail -20 "$WORK/build-$2.log"; fail "npm run build of $2"; }
    mkdir -p "$WORK/ctx-$2"; cp -r "$1/dist" "$1/package.json" "$WORK/ctx-$2/"; cp "$1"/server/data/schema/*.mysql.sql "$WORK/ctx-$2/dist/scripts/"
    printf 'FROM %s\nCOPY dist ./dist\nCOPY package.json ./\nLABEL org.opencontainers.image.version=%s\n' "$REHEARSAL_BASE_IMAGE" "$2" > "$WORK/ctx-$2/Dockerfile"
    docker build -q --pull=false -t "people-pulse:rehearsal-$2" "$WORK/ctx-$2" >/dev/null
  else
    docker build -q --build-arg "RELEASE=$2" -t "people-pulse:rehearsal-$2" "$1" >/dev/null
  fi
}

step "build release v1, and v2 = v1 plus one schema upgrade ($UPGRADE, a new column in the issues store)"
build "$ROOT" v1
rm -rf "$V2"; mkdir -p "$V2"
git ls-files -z | grep -zvE '^(tests|e2e|docs|data/raw|android-twa)/' | xargs -0 cp --parents -t "$V2"
( cd "$V2" && node -e '
  const fs = require("node:fs"), crypto = require("node:crypto"), id = process.argv[1];
  const sql = "ALTER TABLE hamlet ADD COLUMN rehearsal_note TEXT";
  fs.appendFileSync("server/civic/geo/service.ts", `\nregisterMigration("${id}", "${sql}", "issues");\n`); // after the migration that creates hamlet
  const f = "server/data/schema/upgrades.ts", text = fs.readFileSync(f, "utf8");
  const entry = `{ sqlite: "${id}", sqliteSha256: "${crypto.createHash("sha256").update(sql).digest("hex")}", schema: "ALTER TABLE hamlet ADD COLUMN rehearsal_note MEDIUMTEXT COLLATE utf8mb4_bin;" }`;
  // after the released upgrades of the issues store: its place in the list is its number
  const from = text.search(/^  issues: \[/m), close = text.lastIndexOf("],", text.indexOf("survey: [", from));
  if (from < 0 || close < from) throw new Error("upgrades.ts: the list of issues upgrades was not found; adapt the rehearsal");
  const head = text.slice(0, close).trimEnd();
  fs.writeFileSync(f, head + (head.endsWith("}") ? ", " : "") + entry + text.slice(close));
' "$UPGRADE" )
build "$V2" v2

step "database, then the migration job (two at the same moment: the lock makes one of them a no-op), then the users job"
"${DC[@]}" up -d --wait mysql >/dev/null
( "${DC[@]}" --profile job run --rm -T migrate > "$WORK/m1.log" 2>&1; echo $? > "$WORK/m1.rc" ) &
( "${DC[@]}" --profile job run --rm -T migrate > "$WORK/m2.log" 2>&1; echo $? > "$WORK/m2.rc" ) &
wait
cat "$WORK/m1.log"; echo ---; cat "$WORK/m2.log"
[ "$(cat "$WORK/m1.rc")" = 0 ] && [ "$(cat "$WORK/m2.rc")" = 0 ] || fail "a migration job exited non-zero"
"${DC[@]}" --profile job run --rm -T db-users

json() { curl -sS --max-time 20 -H 'content-type: application/json' "$@"; }
signup() { # signup <phone> : prints the session token
  local code body
  code=$(json -d "{\"phone\":\"$1\"}" "$url/api/v1/civic/identity/signup/request" | sed -n 's/.*"dev_otp":"\([0-9]*\)".*/\1/p')
  [ -n "$code" ] || fail "no sign-up code for $1"
  body=$(json -d "{\"phone\":\"$1\",\"otp\":\"$code\",\"pin\":\"583920\",\"consent_version\":\"v1\"}" "$url/api/v1/civic/identity/signup/verify")
  sed -n 's/.*"token":"\([^"]*\)".*/\1/p' <<<"$body"
}
inside() { "${DC[@]}" exec -T "$1" node -e "$2"; }

step "one server on SQLite, one account on it (the app as it runs today)"
export R_STORE_MODE=""
"${DC[@]}" up -d --wait app1 proxy >/dev/null
[ -n "$(signup +919000000001)" ] || fail "sign-up on SQLite failed"
"${DC[@]}" stop app1 >/dev/null

step "copy its four stores to MySQL and verify"
cut() { "${DC[@]}" --profile job run --rm -T cutover "$@"; }
cut window on; cut prepare; cut plan --no-digest; cut run --yes; cut verify; cut window off

step "three servers, every store on MySQL, behind the proxy"
export R_STORE_MODE=data
for n in 1 2 3; do "${DC[@]}" up -d --wait "app$n" >/dev/null; done
curl -fsS "$url/readyz" >/dev/null || fail "proxy does not answer /readyz"
for n in 1 2 3; do
  ready=$(inside "app$n" "fetch('http://127.0.0.1:3000/readyz').then(r=>r.text()).then(console.log)")
  for check in identityDataStore issuesDataStore surveyDataStore auditDataStore sharedStore idempotencyStore contentStore; do
    grep -q "\"$check\"" <<<"$ready" || fail "app$n: /readyz has no $check: $ready"
  done
  ! grep -q '"ok":false' <<<"$ready" || fail "app$n has a failing check: $ready"
  echo "app$n ready: every store check passes"
done

step "a session and an Idempotency-Key work whichever server answers"
TOKEN=$(signup +919000000002); [ -n "$TOKEN" ] || fail "sign-up on MySQL failed"
auth="authorization: Bearer $TOKEN"
for i in $(seq 1 12); do curl -fsS -o /dev/null -H "$auth" "$url/api/v1/civic/identity/me" || fail "the session was refused"; done
for n in 1 2 3; do
  "${DC[@]}" logs "app$n" 2>&1 | grep -q '"method":"GET","route":"civic_identity","status":200' || fail "app$n answered none of the 12 requests: the proxy is not balancing"
done
key=$(node -e 'console.log(require("node:crypto").randomUUID())')
first=0 replayed=0
for i in $(seq 1 9); do
  head=$(curl -sS -D - -o /dev/null -H "$auth" -H "idempotency-key: $key" -H 'content-type: application/json' -d '{}' "$url/api/v1/civic/issues")
  if grep -qi '^idempotency-replayed: true' <<<"$head"; then replayed=$((replayed + 1)); else first=$((first + 1)); fi
done
echo "the same Idempotency-Key sent 9 times: ran $first, replayed $replayed"
[ "$first" = 1 ] && [ "$replayed" = 8 ] || fail "the idempotency record is not shared"

step "the shared limits, on the three servers (scripts/load/shared-limits.ts)"
npx tsx scripts/load/shared-limits.ts --url "$url" || fail "a shared limit did not hold"
for n in 1 2 3; do
  echo "app$n: $(inside "app$n" "fetch('http://127.0.0.1:3000/metrics').then(r=>r.text()).then(t=>console.log(t.split('\n').find(l=>l.startsWith('pulse_shared_rate_fallbacks_total'))))")"
done

probe() { # probe <url> <pause> [header]
  while :; do c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 ${3:+-H "$3"} "$1" || true); echo "$(date +%s.%N) ${c:-000} $1"; sleep "$2"; done; }
traffic_start() {
  : > "$WORK/ready.log"; : > "$WORK/me.log"
  probe "$url/readyz" 0.1 >> "$WORK/ready.log" & PROBE_PIDS=($!)
  probe "$url/api/v1/civic/identity/me" 0.5 "$auth" >> "$WORK/me.log" & PROBE_PIDS+=($!)
}
traffic_check() { # traffic_check <what>
  local p log total bad
  for p in "${PROBE_PIDS[@]}"; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done; PROBE_PIDS=()
  for log in ready.log me.log; do
    total=$(wc -l < "$WORK/$log"); bad=$(awk '$2!=200' "$WORK/$log" | wc -l)
    echo "probes of $log during $1: $total, failed: $bad"
    [ "$total" -ge 10 ] || fail "too few probes to mean anything ($total)"
    [ "$bad" = 0 ] || { awk '$2!=200' "$WORK/$log" | head -5; fail "$bad requests failed during $1"; }
  done; }

roll() { # roll <tag> : replace servers one at a time, waiting for health each time
  local n img
  for n in 1 2 3; do
    export "TAG_$n=$1"
    echo "-- app$n -> $1"; "${DC[@]}" up -d --no-deps --wait "app$n" >/dev/null
    img=$("${DC[@]}" ps -q "app$n" | xargs docker inspect -f '{{.Config.Image}}'); [ "$img" = "people-pulse:rehearsal-$1" ] || fail "app$n runs $img, expected $1"
    sleep 6 # longer than the proxy remembers the old address (nginx resolver valid=5s)
  done; }

step "rolling update v1 -> v2 under probes: the migration job of v2 (one upgrade) first, then one server at a time"
traffic_start
MIGRATE_TAG=v2 "${DC[@]}" --profile job run --rm -T migrate | tee "$WORK/up.log"
grep -q "issues: applied issues_mysql_[0-9]*_$UPGRADE" "$WORK/up.log" || fail "the upgrade was not applied"
MIGRATE_TAG=v2 "${DC[@]}" --profile job run --rm -T db-users
echo "-- app1 restarts still on v1, on the upgraded database (a deploy that stops here must not strand the old release)"
"${DC[@]}" restart app1 >/dev/null; "${DC[@]}" up -d --no-deps --wait app1 >/dev/null || fail "v1 does not start on the upgraded database"
sleep 6
roll v2
sleep 3
traffic_check "the update to v2"

step "rollback v2 -> v1 under probes (the old image runs on the upgraded schema; no down-migration exists)"
traffic_start; sleep 2; roll v1; sleep 3; traffic_check "the rollback to v1"
curl -fsS -o /dev/null -H "$auth" "$url/api/v1/civic/identity/me" || fail "the session made before the update is gone"

printf '\nREHEARSAL PASSED: three servers on MySQL, shared limits held, one upgrade by the migration job, v1 restarts on the upgraded database, update to v2 and rollback to v1 with no failed probe\n'
