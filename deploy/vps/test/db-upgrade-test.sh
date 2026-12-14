#!/usr/bin/env bash
# The database step of app-deploy.sh (S-256) in a throw-away Ubuntu container with every outside command replaced by a stub.
# Nothing is installed or downloaded, so it runs without a network. From PowerShell at the repository root:
#
#   docker run --rm --network none -v "${PWD}/deploy:/src:ro" ubuntu:24.04 bash /src/vps/test/db-upgrade-test.sh
#
# It writes under /etc and /opt, so it refuses to run outside a container. Exit is non-zero on any failure.
set -euo pipefail
[ -e /.dockerenv ] || { echo "run this only inside a Docker container" >&2; exit 2; }

work=$(mktemp -d)
cp -r /src "$work/deploy"
find "$work/deploy" -type f -exec sed -i 's/\r$//' {} +
vps=$work/deploy/vps
s=$work/docker
stubs=$work/stubs
mkdir -p "$s" "$stubs" /etc/nginx/sites-available /etc/nginx/sites-enabled
passes=0 fails=0 out=""
ok() { passes=$((passes + 1)); echo "  ok    $1"; }
bad() { fails=$((fails + 1)); echo "  FAIL  $1"; printf '%s\n' "$out" | tail -25 | sed 's/^/        | /'; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
run() { # expected exit status, description, command...
  local want=$1 what=$2 rc
  shift 2
  set +e; out=$("$@" 2>&1); rc=$?; set -e
  if [ "$rc" = "$want" ]; then ok "$what (exit $rc)"; else bad "$what: expected exit $want, got $rc"; fi
}
has() { grep -qF -- "$1" <<<"$out"; }

cat >"$stubs/docker" <<EOF
#!/bin/sh
echo "docker \$*" >>$s/calls
case "\$1 \$2" in
  "image inspect") grep -qx "\$3" $s/images ;;
  "image ls") ;;
  "image rm") ;;
  "compose version") ;;
  "ps --filter") [ -f $s/running ] && echo "127.0.0.1:3200->3000/tcp" ;;
  "compose -p")
    case " \$* " in
      *" db-migrate node "*--status*) cat $s/status; exit \$(cat $s/status_rc) ;;
      *" run "*" db-migrate "*) echo "migrate \$APP_IMAGE" >>$s/calls; exit \$(cat $s/migrate_rc) ;;
      *" run "*" db-users "*) echo "users \$APP_IMAGE" >>$s/calls ;;
      *" exec -T mysql "*) echo "-- dump"; exit \$(cat $s/dump_rc) ;;
      *" up "*) echo "\$APP_IMAGE" >$s/running ;;
    esac ;;
  *) exit 1 ;;
esac
EOF
cat >"$stubs/curl" <<EOF
#!/bin/sh
case "\$*" in
  *%{http_code}*) printf 200 ;;
  *) ! grep -qx "\$(cat $s/running)" $s/unhealthy 2>/dev/null ;;
esac
EOF
cat >"$stubs/certbot" <<'EOF'
#!/bin/sh
mkdir -p /etc/letsencrypt/live/teluguvoter.com && : >/etc/letsencrypt/live/teluguvoter.com/fullchain.pem
EOF
cat >"$stubs/openssl" <<'EOF'
#!/bin/sh
case $1 in
  rand) head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; echo ;;
  enc) while [ $# -gt 0 ]; do [ "$1" = -out ] && { cat >"$2"; exit 0; }; shift; done; exit 1 ;;
esac
EOF
for c in nginx systemctl ss sleep ip; do printf '#!/bin/sh\nexit 0\n' >"$stubs/$c"; done
printf '#!/bin/sh\necho "203.0.113.1 STREAM teluguvoter.com"\n' >"$stubs/getent"
chmod +x "$stubs"/*
export PATH="$stubs:$PATH"

app=/opt/apps/people-pulse
conf=$vps/apps/people-pulse.conf
deploy() { bash "$vps/app-deploy.sh" "$conf" "$@"; }
rev() { printf "$1%.0s" $(seq 40); }
sha() { rev "$1" | cut -c1-12; }
img() { echo "people-pulse:$(sha "$1")"; }
upload() { # one letter a-f: what the pipeline sends
  local d=$app/releases/$(sha "$1")
  mkdir -p "$d/deploy/mysql"
  cp "$work/deploy/docker-compose.staging.yml" "$work/deploy/docker-compose.mysql.staging.yml" "$work/deploy/staging.env.example" "$d/deploy/"
  cp "$work/deploy/mysql/dump.sh" "$d/deploy/mysql/"
  echo "# release $1" >>"$d/deploy/docker-compose.mysql.staging.yml"
  rev "$1" >"$d/REVISION"
  img "$1" >>"$s/images"
}
up() { : >"$s/calls"; deploy up --from "$app/releases/$(sha "$1")" --image "$(img "$1")"; }
state() { sed -n "s/^$1=//p" "$app/release.env"; }
installed() { tail -1 "$app/deploy/docker-compose.mysql.staging.yml"; }
line() { grep -nF -- "$1" "$s/calls" | head -1 | cut -d: -f1; }
before() { local a b; a=$(line "$1"); b=$(line "$2"); [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; }
none() { ! grep -qF -- "$1" "$s/calls"; }
dumps() { ls "$app/deploy/mysql/dumps" 2>/dev/null | wc -l; }
: >"$s/images"; : >"$s/calls"
pending() { echo "identity: pending identity_mysql_003_x" >"$s/status"; echo 1 >"$s/status_rc"; }
current() { echo "identity: up to date" >"$s/status"; echo 0 >"$s/status_rc"; }
current; echo 0 >"$s/migrate_rc"; echo 0 >"$s/dump_rc"

echo "== stores on SQLite: the databases are left alone"
upload a
run 0 "first deploy" up a
check "no database job ran" none "db-migrate"
check "the overlay travels with the release" test "$(installed)" = "# release a"
check "and the dump script" test -f "$app/deploy/mysql/dump.sh"

echo "== stores on MySQL"
echo "PP_IDENTITY_STORE=data" >>"$app/deploy/staging.env"
upload b
pending
: >"$s/calls"
run 0 "plan" deploy plan --from "$app/releases/$(sha b)" --image "$(img b)"
check "plan says what it would do" has "db-migrate"
check "plan runs no job" none " run "
current
run 0 "a release with no new upgrade" up b
check "it asks the new image" grep -q "db-migrate node dist/scripts/db-migrate.cjs --status" "$s/calls"
check "and changes nothing" none "migrate people-pulse"
check "no dump" test "$(dumps)" = 0

upload c
pending
run 0 "a release with a new upgrade" up c
check "dump before db-migrate" before "exec -T mysql" "migrate $(img c)"
check "db-migrate before db-users" before "migrate $(img c)" "users $(img c)"
check "db-users before the new app starts" before "users $(img c)" " up -d"
check "the jobs never recreate the database" grep -q "run --rm -T --no-deps db-migrate" "$s/calls"
check "one dump was made" test "$(dumps)" = 1
check "c is current" test "$(state CURRENT_IMAGE)" = "$(img c)"

upload d
echo "identity: FAILED connect ECONNREFUSED" >"$s/status"; echo 1 >"$s/status_rc"
run 1 "a database that cannot be asked stops the deploy" up d
check "no upgrade" none "migrate people-pulse"
check "the app is not replaced" none " up -d"
check "c stays current" test "$(state CURRENT_IMAGE)" = "$(img c)"
check "c's files are back" test "$(installed)" = "# release c"

echo "survey: DRIFT survey_mysql_001_baseline" >"$s/status"
run 1 "drift stops the deploy" up d
check "no upgrade" none "migrate people-pulse"

pending; echo 1 >"$s/dump_rc"
run 1 "a failed dump stops the deploy" up d
check "no upgrade without a backup" none "migrate people-pulse"
echo 0 >"$s/dump_rc"; echo 1 >"$s/migrate_rc"
run 1 "a failed migration stops the deploy" up d
check "no users job" none "users people-pulse"
check "the app is not replaced" none " up -d"
check "c stays current" test "$(state CURRENT_IMAGE)" = "$(img c)"
echo 0 >"$s/migrate_rc"

img d >"$s/unhealthy"
run 1 "an unhealthy release after an upgrade" up d
check "c is running again" test "$(cat "$s/running")" = "$(img c)"
check "it warns about the upgraded databases" has "fix forward"
rm "$s/unhealthy"

rm "$app/deploy/docker-compose.mysql.staging.yml" "$app/releases/$(sha d)/deploy/docker-compose.mysql.staging.yml"
run 1 "stores on MySQL without the overlay stops the deploy" up d
check "it says why" has "is missing"
check "the app is not replaced" none " up -d"

echo
echo "passed $passes, failed $fails"
[ "$fails" = 0 ]
