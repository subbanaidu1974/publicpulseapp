#!/usr/bin/env bash
# Rolling-deploy and rollback rehearsal on this machine (S-275). Needs Docker (with the compose plugin), openssl and curl.
#   bash scripts/deploy-rehearsal.sh            build two releases, deploy v1, roll to v2, roll back to v1
#   KEEP=1 bash scripts/deploy-rehearsal.sh     leave the containers up afterwards (docker compose -p pp-rehearsal down -v to remove)
# It creates a throwaway MySQL with its own certificate, runs the migration job over TLS (twice at once, to show the lock), starts three app
# servers behind nginx, sends a request every 100 ms through the proxy during each update, and fails if any request fails. Nothing leaves
# this machine and nothing in it is a real secret. Exit 0 only when every step passed.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${REHEARSAL_PORT:-18080}"
WORK="$(mktemp -d)"; export REHEARSAL_DIR="$WORK" REHEARSAL_PORT="$PORT"
DC=(docker compose -f deploy/docker-compose.rehearsal.yml)
LOG="$WORK/traffic.log"
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'REHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() { [ -n "${PROBE_PID:-}" ] && kill "$PROBE_PID" 2>/dev/null || true; if [ "${KEEP:-0}" != 1 ]; then "${DC[@]}" --profile job down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$WORK"; fi; }
trap cleanup EXIT

command -v docker >/dev/null && docker info >/dev/null 2>&1 || fail "Docker is not available"
command -v openssl >/dev/null || fail "openssl is not available"
command -v curl >/dev/null || fail "curl is not available"

step "certificates (a throwaway CA and a server certificate naming the host \"mysql\")"
mkdir -p "$WORK/certs"
( cd "$WORK/certs"
  export MSYS_NO_PATHCONV=1
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=pp-rehearsal-ca" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=mysql" 2>/dev/null
  printf 'subjectAltName=DNS:mysql\n' > san.ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days 2 -extfile san.ext 2>/dev/null
  chmod 644 server.key ca.pem server.pem )
printf 'CREATE DATABASE pp_identity; CREATE DATABASE pp_issues; CREATE DATABASE pp_survey; CREATE DATABASE pp_audit;\n' > "$WORK/init.sql"

step "build release v1 and v2 (v2 reuses every layer; only the release label differs)"
for v in v1 v2; do docker build -q --build-arg RELEASE=$v -t people-pulse:rehearsal-$v . >/dev/null; done

step "database, then the migration job (two at the same moment: the lock makes one of them a no-op)"
"${DC[@]}" up -d --wait mysql >/dev/null
( "${DC[@]}" --profile job run --rm -T migrate > "$WORK/m1.log" 2>&1; echo $? > "$WORK/m1.rc" ) &
( "${DC[@]}" --profile job run --rm -T migrate > "$WORK/m2.log" 2>&1; echo $? > "$WORK/m2.rc" ) &
wait
cat "$WORK/m1.log"; echo ---; cat "$WORK/m2.log"
[ "$(cat "$WORK/m1.rc")" = 0 ] && [ "$(cat "$WORK/m2.rc")" = 0 ] || fail "a migration job exited non-zero"
APPLIED=$(cat "$WORK/m1.log" "$WORK/m2.log" | grep -ciE "applied|migrat" || true)
echo "migration output lines mentioning migrations: $APPLIED"

step "start v1: three servers behind the proxy"
"${DC[@]}" up -d --wait app1 app2 app3 proxy >/dev/null
url="http://127.0.0.1:$PORT"
curl -fsS "$url/readyz" >/dev/null || fail "proxy does not answer /readyz"

probe() { while :; do c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$url/readyz" || echo 000); echo "$(date +%s.%N) $c"; sleep 0.1; done; }
traffic_start() { : > "$LOG"; probe >> "$LOG" & PROBE_PID=$!; }
traffic_check() { kill "$PROBE_PID" 2>/dev/null || true; wait "$PROBE_PID" 2>/dev/null || true; PROBE_PID=""
  total=$(wc -l < "$LOG"); bad=$(awk '$2!=200' "$LOG" | wc -l); echo "requests during $1: $total, failed: $bad"
  [ "$total" -ge 20 ] || fail "too few probes to mean anything ($total)"; [ "$bad" = 0 ] || fail "$bad requests failed during $1"; }

roll() { # roll <tag> : replace servers one at a time, waiting for health each time
  for n in 1 2 3; do
    export "TAG_$n=$1"
    echo "-- app$n -> $1"; "${DC[@]}" up -d --no-deps --wait app$n >/dev/null
    img=$("${DC[@]}" ps -q app$n | xargs docker inspect -f '{{.Config.Image}}'); [ "$img" = "people-pulse:rehearsal-$1" ] || fail "app$n runs $img, expected $1"
    sleep 1
  done; }

step "rolling update v1 -> v2 (migration job of v2 first, then one server at a time)"
MIGRATE_TAG=v2 "${DC[@]}" --profile job run --rm -T migrate | tail -5
traffic_start; roll v2; traffic_check "the update to v2"

step "rollback v2 -> v1 (the old image runs on the unchanged schema; no down-migration exists)"
traffic_start; roll v1; traffic_check "the rollback to v1"

step "what the servers said about shutdown"
"${DC[@]}" logs app1 2>&1 | grep -E "SIGTERM|draining" | head -3 || true

printf '\nREHEARSAL PASSED: migration job twice over TLS, update to v2 and rollback to v1 with no failed request\n'
