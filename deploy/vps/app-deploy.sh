#!/usr/bin/env bash
# One deploy script for every Docker Compose web app on this shared VPS (nginx + Let's Encrypt on the host).
# Run it ON the server, as root (the IONOS console works). Each app has a small settings file in apps/ (see
# apps/example.conf). It never touches another app's nginx file, certificate, containers or volumes.
#
#   bash app-deploy.sh apps/people-pulse.conf check      report what is ready and what is missing; changes nothing
#   bash app-deploy.sh apps/people-pulse.conf plan       print what "up" would do; changes nothing
#   bash app-deploy.sh apps/people-pulse.conf up         deploy or update this one app
#   bash app-deploy.sh apps/people-pulse.conf down       stop this app's containers (keeps its data volume)
#   bash app-deploy.sh apps/people-pulse.conf rollback   go back to the previous image and compose file (SOURCE=upload)
#   bash app-deploy.sh apps/people-pulse.conf release    print which release runs (release.env; no secrets)
#
# Options for plan and up:
#   --from <APP_DIR>/releases/<commit12>   the release files to install (SOURCE=upload)
#   --image <name:tag>                     the image to run (BUILD=0)
#
# What "up" does, in order, stopping at the first problem:
#   1 preflight (tools, memory, port, DNS, no other site or app using the same name or port)
#   2 code: SOURCE=git clones or fast-forward pulls the repository; SOURCE=upload copies the compose file and env
#     example from the release folder (without --from the installed files and the current image are used again)
#   3 settings file: made from the example once; listed secrets are filled with random values only if empty
#   3b databases (only with DB_COMPOSE_FILE and a PP_..._STORE=data line in the settings file): when the new image has
#     a migration the MySQL databases lack, dump them (mysql/dump.sh), then run its db-migrate and db-users jobs
#   4 containers: docker compose up -d, then wait until the app answers on its loopback port. SOURCE=upload records
#     the release in release.env, and puts the current one back if the new one does not become healthy
#   5 nginx: this app's own site file, tested with nginx -t before every reload, the old file restored on failure
#   6 certificate: certbot (webroot) once, renewal is left to the server's existing certbot timer
#   7 verify: the public address answers over HTTPS; the other sites on this server still answer
# No secret is printed. Nothing is opened to the internet except through nginx on ports 80 and 443.
set -euo pipefail

# Step 2 may update the very folder this script lives in. Run from a private copy so a changed file cannot
# be read half old, half new while it runs.
if [ "${APP_DEPLOY_COPY:-}" != "$0" ]; then
  self=$(mktemp) && cp "$0" "$self"
  APP_DEPLOY_HOME=$(cd "$(dirname "$0")" && pwd) APP_DEPLOY_COPY=$self exec bash "$self" "$@"
fi
trap 'rm -f "$APP_DEPLOY_COPY"' EXIT

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit "${1:-2}"; }
[ $# -ge 2 ] || usage
conf=$1
cmd=$2
shift 2
case $cmd in check | plan | up | down | rollback | release) ;; *) usage ;; esac
from= image=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] && [ -n "$2" ] || usage
  case $1 in --from) from=$2 ;; --image) image=$2 ;; *) usage ;; esac
  shift 2
done
case $cmd in plan | up) ;; *) [ -z "$from$image" ] || usage ;; esac
[ -r "$conf" ] || { echo "cannot read $conf" >&2; exit 2; }

# ---- settings (plain KEY=value lines; only these names are read) -----------------------------------------------
APP_NAME= DOMAIN= WWW=1 PORT= REPO_URL= BRANCH=main APP_DIR= COMPOSE_FILE= ENV_FILE= ENV_EXAMPLE=
GEN_SECRETS= HEALTH_PATH=/healthz BLOCK_PATHS= MAX_BODY=4m WEBROOT=/var/www/html MIN_FREE_MB=600 OTHER_SITES=
BUILD=1 IMAGE= SOURCE=git DB_COMPOSE_FILE=
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  case $line in '' | '#'*) continue ;; esac
  key=${line%%=*}
  value=
  [[ $line != *=* ]] || value=${line#*=} # the value may contain "="
  value=${value#\"}; value=${value%\"}
  case $key in
    APP_NAME | DOMAIN | WWW | PORT | REPO_URL | BRANCH | APP_DIR | COMPOSE_FILE | ENV_FILE | ENV_EXAMPLE | GEN_SECRETS | HEALTH_PATH | BLOCK_PATHS | MAX_BODY | WEBROOT | MIN_FREE_MB | OTHER_SITES | BUILD | IMAGE | SOURCE | DB_COMPOSE_FILE)
      printf -v "$key" '%s' "$value" ;;
    CONTAINER_PORT | SMOKE_ENV | SMOKE_PATHS | SMOKE_MEMORY | SMOKE_MAX_MB | CI_WORKFLOW) ;; # for the local pipeline
    *) echo "unknown setting $key in $conf" >&2; exit 2 ;;
  esac
done <"$conf"

need() { [ -n "${!1}" ] || { echo "$conf: $1 is required" >&2; exit 2; }; }
for v in APP_NAME DOMAIN PORT REPO_URL APP_DIR COMPOSE_FILE ENV_FILE; do need "$v"; done
[[ $APP_NAME =~ ^[a-z][a-z0-9-]*$ ]] || { echo "APP_NAME: lowercase letters, digits, dashes" >&2; exit 2; }
[ "$(basename "$conf")" = "$APP_NAME.conf" ] || { echo "$conf: the file name must be $APP_NAME.conf" >&2; exit 2; }
[[ $DOMAIN =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]] || { echo "DOMAIN looks wrong: $DOMAIN" >&2; exit 2; }
[[ $PORT =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || { echo "PORT must be 1024 to 65535" >&2; exit 2; }
[[ $APP_DIR == /* && $ENV_FILE == /* && $WEBROOT == /* ]] || { echo "APP_DIR, ENV_FILE and WEBROOT must be absolute paths" >&2; exit 2; }
[[ $BRANCH =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "BRANCH looks wrong" >&2; exit 2; }
[[ $BLOCK_PATHS =~ ^[A-Za-z0-9_/|.-]*$ ]] || { echo "BLOCK_PATHS: names like metrics|admin-private, no regex characters" >&2; exit 2; }
APP_DIR=${APP_DIR%/}
[[ $DB_COMPOSE_FILE != /* && $DB_COMPOSE_FILE != *..* && $DB_COMPOSE_FILE =~ ^[A-Za-z0-9._/-]*$ ]] || { echo "DB_COMPOSE_FILE must be a plain path inside the repository" >&2; exit 2; }
image_ref='^[A-Za-z0-9][A-Za-z0-9._/:@-]*$'
case $SOURCE in git | upload) ;; *) echo "SOURCE is git or upload" >&2; exit 2 ;; esac
if [ "$SOURCE" = upload ]; then
  [ "$BUILD" = 0 ] || { echo "SOURCE=upload needs BUILD=0: there is no code on the server to build" >&2; exit 2; }
  [[ $IMAGE =~ $image_ref ]] || { echo "SOURCE=upload needs IMAGE=<name:tag>" >&2; exit 2; }
  for f in "$COMPOSE_FILE" "$ENV_EXAMPLE"; do
    [[ $f != /* && $f != *..* && $f =~ ^[A-Za-z0-9._/-]*$ ]] || { echo "COMPOSE_FILE and ENV_EXAMPLE must be plain paths inside the repository: $f" >&2; exit 2; }
    [ -z "$f" ] || [ "$APP_DIR/$f" != "$ENV_FILE" ] || { echo "ENV_FILE must not be the same file as $f: it holds the secrets" >&2; exit 2; }
  done
fi
[ -z "$from" ] || [ "$SOURCE" = upload ] || { echo "--from needs SOURCE=upload" >&2; exit 2; }
if [ -n "$image" ]; then
  [ "$BUILD" = 0 ] || { echo "--image needs BUILD=0" >&2; exit 2; }
  [[ $image =~ $image_ref ]] || { echo "--image looks wrong" >&2; exit 2; }
  [ "$SOURCE" = git ] || [ -n "$from" ] || { echo "--image needs --from: the image and its release files go together" >&2; exit 2; }
fi

[ "$(id -u)" = 0 ] || { echo "run as root on the server" >&2; exit 2; }
site=/etc/nginx/sites-available/$APP_NAME
enabled=/etc/nginx/sites-enabled/$APP_NAME
marker="# managed by app-deploy.sh for $APP_NAME"
compose=(docker compose -p "$APP_NAME" -f "$APP_DIR/$COMPOSE_FILE")
names=("$DOMAIN"); [ "$WWW" = 1 ] && names+=("www.$DOMAIN")

# one deploy or rollback at a time, across all apps on this server
case $cmd in
  up | rollback)
    exec {lock}>/var/lock/app-deploy.lock
    flock -n "$lock" || { echo "another deploy or rollback is running on this server; try again later" >&2; exit 1; }
    ;;
esac

# ---- release record (SOURCE=upload) -----------------------------------------------------------------------------
state=$APP_DIR/release.env
state_get() { [ ! -f "$state" ] || sed -n "s/^$1=//p" "$state" | head -1; }
cur_image=$(state_get CURRENT_IMAGE) cur_rev=$(state_get CURRENT_REVISION)
prev_image=$(state_get PREVIOUS_IMAGE) prev_rev=$(state_get PREVIOUS_REVISION)
if [ "$cmd" = release ]; then
  [ ! -f "$state" ] || cat "$state"
  exit 0
fi

# what plan and up are about to run
run_image=${image:-$IMAGE} run_rev=
if [ "$SOURCE" = upload ]; then
  if [ -n "$from" ]; then
    from=${from%/}
    name=$(basename "$from")
    [ "$(dirname "$from")" = "$APP_DIR/releases" ] && [[ $name =~ ^[0-9a-f]{12}$ ]] && [ -d "$from" ] && [ ! -L "$from" ] ||
      { echo "--from must be a release folder directly under $APP_DIR/releases/ (named with 12 characters of the commit)" >&2; exit 2; }
    run_rev=$(tr -d '\r\n' <"$from/REVISION")
    [[ $run_rev =~ ^[0-9a-f]{40}$ ]] && [ "${run_rev:0:12}" = "$name" ] || { echo "$from/REVISION does not match the folder name" >&2; exit 2; }
    for f in "$COMPOSE_FILE" $ENV_EXAMPLE; do
      [ -f "$from/$f" ] || { echo "$from/$f is missing" >&2; exit 2; }
    done
  else
    run_image=$cur_image run_rev=$cur_rev
    if [ "$cmd" = up ] && [ -z "$cur_image" ]; then
      echo "no release of $APP_NAME yet: run up with --from and --image (npm run deploy does this)" >&2
      exit 1
    fi
  fi
fi

ok=0 bad=0
say() { printf '%-8s %s\n' "$1" "$2"; }
pass() { ok=$((ok + 1)); say ok "$1"; }
fail() { bad=$((bad + 1)); say MISSING "$1"; }
step() { printf '\n== %s\n' "$1"; }
act() { if [ "$cmd" = plan ]; then say would "$*"; else "$@"; fi; }

# ---- 1 preflight ------------------------------------------------------------------------------------------------
preflight() {
  step "1 preflight for $APP_NAME ($DOMAIN, loopback port $PORT)"
  local tools="docker nginx certbot curl openssl"
  [ "$SOURCE" != git ] || tools="$tools git"
  for t in $tools; do command -v "$t" >/dev/null && pass "$t installed" || fail "$t not installed"; done
  docker compose version >/dev/null 2>&1 && pass "docker compose v2" || fail "docker compose v2"
  local free; free=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
  [ "$free" -ge "$MIN_FREE_MB" ] && pass "free memory ${free} MB (needs $MIN_FREE_MB)" || fail "free memory ${free} MB is under $MIN_FREE_MB"
  # the port must be free, or already held by this app's own container
  local holder; holder=$(ss -ltnH "sport = :$PORT" 2>/dev/null | head -1 || true)
  if [ -z "$holder" ]; then pass "port $PORT is free"
  elif docker ps --filter "label=com.docker.compose.project=$APP_NAME" --format '{{.Ports}}' 2>/dev/null | grep -q "127.0.0.1:$PORT->"; then pass "port $PORT is held by $APP_NAME itself (an update)"
  else fail "port $PORT is used by something else: pick another PORT"; fi
  # the port and the domain must not belong to another app, even one that is not running now
  local owner="" reserved="$APP_DEPLOY_HOME/ports.reserved"
  [ ! -f "$reserved" ] || owner=$(awk -v p="$PORT" -v me="$APP_NAME" '{ sub(/\r$/, "") } $1 == p && $2 != me { print $2; exit }' "$reserved")
  [ -z "$owner" ] && pass "port $PORT is not reserved for another app" || fail "port $PORT is reserved for $owner (ports.reserved)"
  local other lines taken=""
  for other in "$(dirname "$conf")"/*.conf; do
    # example.conf is the template, not an app
    case $(basename "$other") in "$APP_NAME.conf" | example.conf) continue ;; esac
    lines=$(tr -d '\r"' <"$other")
    ! grep -qx "PORT=$PORT" <<<"$lines" || taken+=" PORT=$PORT in $(basename "$other")"
    ! grep -qx "DOMAIN=$DOMAIN" <<<"$lines" || taken+=" DOMAIN=$DOMAIN in $(basename "$other")"
  done
  [ -z "$taken" ] && pass "no other app settings use this port or domain" || fail "already used:$taken"
  # an uploaded release is never pulled: its image must have been sent first
  if [ "$SOURCE" = upload ] && [ "$cmd" != check ] && [ -n "$run_image" ]; then
    docker image inspect "$run_image" >/dev/null 2>&1 && pass "image $run_image is on this server" || fail "image $run_image is not on this server (send it with docker load first)"
  fi
  # DNS: warn only. A wrong record makes the certificate request fail, which step 6 then reports.
  local have mine
  have=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1 {print $1}' || true)
  mine=$(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' ' || true)
  if [ -z "$have" ]; then fail "$DOMAIN does not resolve yet (add the DNS A records first)"
  elif [[ " $mine " == *" $have "* ]]; then pass "$DOMAIN resolves to this server ($have)"
  else say warn "$DOMAIN resolves to $have, this server has: $mine (fine behind a NAT or proxy, otherwise fix the A record)"; fi
  # no other site may already answer for these names
  local clash=""
  for n in "${names[@]}"; do
    clash+=$(grep -lE "server_name[^;]*[[:space:]]$n[[:space:];]|server_name[[:space:]]+$n[[:space:];]" /etc/nginx/sites-enabled/* 2>/dev/null | grep -v "/$APP_NAME\$" || true)
  done
  [ -z "$clash" ] && pass "no other nginx site uses ${names[*]}" || fail "another nginx site already uses these names: $clash"
  if [ -e "$site" ] && ! grep -qF "$marker" "$site"; then fail "$site exists and is not managed by this script: not touching it"; else pass "nginx site file is free or ours"; fi
  nginx -t >/dev/null 2>&1 && pass "nginx configuration is valid now" || fail "nginx -t fails before we change anything: fix that first"
  [ "$bad" = 0 ] || { echo; echo "preflight found $bad problem(s); nothing was changed."; return 1; }
}

# ---- 2 code -----------------------------------------------------------------------------------------------------
install_release() { # $1 = release folder: copy its compose file and env example into APP_DIR
  local f
  for f in "$COMPOSE_FILE" $ENV_EXAMPLE; do
    act install -m 644 -D "$1/$f" "$APP_DIR/$f"
  done
  # the database jobs and the dump script travel with the release too, when it has them
  [ -n "$DB_COMPOSE_FILE" ] || return 0
  for f in "$DB_COMPOSE_FILE" "$(dirname "$DB_COMPOSE_FILE")/mysql/dump.sh"; do
    [ ! -f "$1/$f" ] || act install -m 644 -D "$1/$f" "$APP_DIR/$f"
  done
}
fetch_code() {
  step "2 code"
  if [ "$SOURCE" = upload ]; then
    if [ -n "$from" ]; then
      install_release "$from"
      [ "$cmd" = plan ] || say ok "release files of $run_rev"
    elif [ -n "$run_image" ]; then say ok "keeping the installed files and $run_image"
    else say would "need a release: run with --from and --image"; fi
    return 0
  fi
  if [ -d "$APP_DIR/.git" ]; then
    act git -C "$APP_DIR" fetch -q origin "$BRANCH"
    act git -C "$APP_DIR" checkout -q "$BRANCH"
    act git -C "$APP_DIR" merge -q --ff-only "origin/$BRANCH"
  else
    act mkdir -p "$(dirname "$APP_DIR")"
    act git clone -q --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
  fi
  [ "$cmd" = plan ] || say ok "at $(git -C "$APP_DIR" log --oneline -1)"
}

# ---- 3 settings file --------------------------------------------------------------------------------------------
settings() {
  step "3 settings file $ENV_FILE"
  if [ ! -f "$ENV_FILE" ]; then
    [ -n "$ENV_EXAMPLE" ] || { echo "no $ENV_FILE and no ENV_EXAMPLE to start from" >&2; return 1; }
    act install -m 600 -D "$APP_DIR/$ENV_EXAMPLE" "$ENV_FILE"
  fi
  [ "$cmd" = plan ] && return 0
  chmod 600 "$ENV_FILE"
  local k secret
  for k in $GEN_SECRETS; do
    # fill only when the line is missing or empty; an existing value is never replaced
    if grep -qE "^$k=.+" "$ENV_FILE"; then say ok "$k already set"
    else
      sed -i "/^$k=/d" "$ENV_FILE"
      secret=$(openssl rand -hex 32)
      printf '%s=%s\n' "$k" "$secret" >>"$ENV_FILE"
      say changed "$k generated (value not shown). Copy it to a password manager if it protects backups."
    fi
  done
  if grep -Eq '^[A-Z0-9_]+=.*<[^<>@]*>' "$ENV_FILE"; then echo "$ENV_FILE still has <placeholder> values: fill or empty them" >&2; return 1; fi
}

# ---- 3b databases -----------------------------------------------------------------------------------------------
# A release that changes a store which already runs on MySQL carries a numbered migration, and the app refuses to start on a database
# that lacks it. Run the new image's jobs before its containers: the running (previous) app keeps working, migrations only add.
upgraded=0
upgrade_databases() {
  [ -n "$DB_COMPOSE_FILE" ] || return 0
  grep -qE '^PP_(IDENTITY|ISSUES|SURVEY|AUDIT)_STORE=data[[:space:]]*$' "$ENV_FILE" 2>/dev/null || return 0
  step "3b databases (stores on MySQL)"
  if [ "$cmd" = plan ]; then say would "ask $run_image whether the databases are behind; if so dump them, run db-migrate, then db-users"; return 0; fi
  [ -n "$run_image" ] || { echo "BUILD=0 needs IMAGE=<name:tag> in $conf" >&2; return 1; }
  local overlay=$APP_DIR/$DB_COMPOSE_FILE dump out status=0
  dump=$(dirname "$overlay")/mysql/dump.sh
  [ -f "$overlay" ] || { echo "the stores are on MySQL but $overlay is missing: nothing changed" >&2; return 1; }
  export APP_IMAGE=$run_image
  # --no-deps: a deploy never recreates the database container
  local db=("${compose[@]}" -f "$overlay")
  out=$("${db[@]}" run --rm -T --no-deps db-migrate node dist/scripts/db-migrate.cjs --status 2>&1) || status=$?
  printf '%s\n' "$out"
  [ "$status" != 0 ] || { say ok "no new upgrade"; return 0; }
  if [ "$status" != 1 ] || ! grep -q ': pending ' <<<"$out" || grep -qE ': (FAILED|DRIFT)' <<<"$out"; then
    echo "cannot tell what the databases need (is the mysql container up?): nothing changed" >&2; return 1
  fi
  [ -f "$dump" ] || { echo "$dump is missing: not changing the databases without a backup" >&2; return 1; }
  DC="${db[*]}" bash "$dump" || { echo "the backup failed: the databases were not changed" >&2; return 1; }
  say ok "backup made"
  upgraded=1
  "${db[@]}" run --rm -T --no-deps db-migrate || { echo "db-migrate failed: the running release is untouched; read docs/backend/MIGRATIONS.md before running it again" >&2; return 1; }
  "${db[@]}" run --rm -T --no-deps db-users || { echo "db-users failed: run it again before deploying" >&2; return 1; }
  say changed "databases upgraded"
}

# ---- 4 containers -----------------------------------------------------------------------------------------------
containers() {
  step "4 containers (compose project $APP_NAME)"
  if [ "$BUILD" = 1 ]; then
    act "${compose[@]}" up -d --build
  else
    # the image is built elsewhere (a developer machine or CI): use it, never build on this small server
    if [ -z "$run_image" ]; then
      [ "$cmd" = plan ] && return 0
      echo "BUILD=0 needs IMAGE=<name:tag> in $conf" >&2; return 1
    fi
    export APP_IMAGE=$run_image
    if ! docker image inspect "$run_image" >/dev/null 2>&1; then
      if [ "$SOURCE" = upload ]; then
        [ "$cmd" = plan ] && return 0
        echo "image $run_image is not on this server: docker load it first" >&2; return 1
      fi
      if [ "$cmd" = plan ]; then say would "pull $run_image (or it must be loaded first with: gunzip -c file.tar.gz | docker load)"
      else docker pull "$run_image" || { echo "image $run_image is not on this server: pull it or docker load it first" >&2; return 1; }; fi
    fi
    act "${compose[@]}" up -d --no-build
  fi
  [ "$cmd" = plan ] && return 0
  local i
  for i in $(seq 1 60); do
    curl -fsS -m 3 "http://127.0.0.1:$PORT$HEALTH_PATH" >/dev/null 2>&1 && { say ok "answers on 127.0.0.1:$PORT$HEALTH_PATH"; return 0; }
    sleep 3
  done
  echo "the app did not answer on 127.0.0.1:$PORT$HEALTH_PATH in 3 minutes. Look: ${compose[*]} logs --tail 80" >&2
  return 1
}

# ---- 5 nginx ----------------------------------------------------------------------------------------------------
write_site() { # $1 = http | https
  local www_names="" n
  for n in "${names[@]}"; do www_names+=" $n"; done
  {
    echo "$marker"
    echo "# Generated from $conf. Edit the settings file and run \"up\" again, not this file."
    echo "server {"
    echo "    listen 80;"; echo "    listen [::]:80;"
    echo "    server_name${www_names};"
    echo "    server_tokens off;"
    echo "    location /.well-known/acme-challenge/ { root $WEBROOT; }"
    echo "    location / { return 301 https://$DOMAIN\$request_uri; }"
    echo "}"
    if [ "$1" = https ]; then
      local cert="/etc/letsencrypt/live/$DOMAIN"
      if [ "$WWW" = 1 ]; then
        cat <<EOF
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name www.$DOMAIN;
    server_tokens off;
    ssl_certificate     $cert/fullchain.pem;
    ssl_certificate_key $cert/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    return 308 https://$DOMAIN\$request_uri;
}
EOF
      fi
      cat <<EOF
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $DOMAIN;
    server_tokens off;
    ssl_certificate     $cert/fullchain.pem;
    ssl_certificate_key $cert/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size $MAX_BODY;
    client_header_timeout 10s;
    client_body_timeout 30s;
    gzip on;
    gzip_comp_level 5;
    gzip_proxied any;
    gzip_types text/plain text/css text/xml application/json application/javascript text/javascript application/xml image/svg+xml;
EOF
      [ -z "$BLOCK_PATHS" ] || printf '    location ~ ^/(%s)(/|$) { return 404; }\n' "$BLOCK_PATHS"
      cat <<EOF
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Request-Id \$request_id;
        proxy_set_header Forwarded "";
        proxy_set_header X-Real-IP "";
        # nginx compresses (gzip above); the app behind it always answers uncompressed
        proxy_set_header Accept-Encoding "";
        proxy_set_header Connection "";
        proxy_next_upstream error timeout http_502;
        proxy_next_upstream_timeout 5s;
        proxy_read_timeout 60s;
    }
}
EOF
    fi
  } >"$site.new"
}
apply_site() { # install $site.new, test, reload; put the previous file back if nginx refuses it
  local had=0
  [ -f "$site" ] && { cp -p "$site" "$site.prev"; had=1; }
  mv "$site.new" "$site"
  ln -sfn "$site" "$enabled"
  if nginx -t >/dev/null 2>&1; then systemctl reload nginx; rm -f "$site.prev"; return 0; fi
  nginx -t 2>&1 | tail -5 >&2 || true # nginx -t fails here: without this, pipefail ends the script before the restore
  if [ $had = 1 ]; then mv "$site.prev" "$site"; else rm -f "$site" "$enabled"; fi
  echo "nginx refused the new file; the previous state is back" >&2
  return 1
}
web() {
  step "5 nginx site $site"
  if [ "$cmd" = plan ]; then say would "write $site (http first, then https once the certificate exists), nginx -t, reload"; return 0; fi
  mkdir -p "$WEBROOT"
  if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
    write_site http; apply_site
    step "6 certificate for ${names[*]}"
    local args=(); for n in "${names[@]}"; do args+=(-d "$n"); done
    certbot certonly --webroot -w "$WEBROOT" --non-interactive --agree-tos --register-unsafely-without-email "${args[@]}" ||
      { echo "certbot failed: check that the A records point here and port 80 is open, then run up again" >&2; return 1; }
  else
    step "6 certificate: already present"
  fi
  write_site https; apply_site
  say ok "site is live"
}

# ---- 7 verify ---------------------------------------------------------------------------------------------------
verify() {
  step "7 verify"
  [ "$cmd" = plan ] && return 0
  local code try
  # right after a reload an old nginx worker may still answer, so give it a few tries
  for try in 1 2 3 4 5; do
    code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN$HEALTH_PATH" || true)
    [ "$code" = 200 ] && break
    [ "$try" = 5 ] || sleep 2
  done
  [ "$code" = 200 ] && say ok "https://$DOMAIN$HEALTH_PATH answers 200" || { echo "https://$DOMAIN$HEALTH_PATH answered '$code'" >&2; return 1; }
  local o
  for o in $OTHER_SITES; do
    code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://$o/" || true)
    case $code in 2* | 3*) say ok "other site $o still answers ($code)" ;; *) say WARN "other site $o answered '$code': look at it now" ;; esac
  done
}

# ---- release record, restore, rollback, clean up ----------------------------------------------------------------
# Run a step without ending the script when it fails; inside the step "stop at the first error" still applies.
attempt() { set +e; (set -e; "$@"); rc=$?; set -e; }

write_state() { # current image, current revision, previous image, previous revision
  printf 'CURRENT_IMAGE=%s\nCURRENT_REVISION=%s\nPREVIOUS_IMAGE=%s\nPREVIOUS_REVISION=%s\nDEPLOYED_AT=%s\n' \
    "$1" "$2" "$3" "$4" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$state.new"
  chmod 644 "$state.new"
  mv "$state.new" "$state"
}
record_release() {
  [ "$SOURCE" = upload ] || return 0
  # redeploying the current image keeps the way back as it was
  if [ "$run_image" = "$cur_image" ]; then write_state "$run_image" "$run_rev" "$prev_image" "$prev_rev"
  else write_state "$run_image" "$run_rev" "$cur_image" "$cur_rev"; fi
  say ok "recorded release $run_image"
}

restore_files() { # put the current release's files back after a failed change
  [ "$SOURCE" = upload ] && [ -n "$cur_rev" ] || return 0
  local dir=$APP_DIR/releases/${cur_rev:0:12}
  if [ -f "$dir/$COMPOSE_FILE" ]; then install_release "$dir"; say changed "restored the files of $cur_rev"
  else say WARN "$dir is gone: the installed files could not be restored"; fi
}
restore_release() { # the new containers are not healthy: go back to the current release if there is one
  [ "$SOURCE" = upload ] && [ -n "$cur_image" ] || return 0
  step "restoring the current release $cur_image"
  restore_files
  run_image=$cur_image
  attempt containers
  [ "$rc" = 0 ] && say ok "$cur_image is running again" || say WARN "$cur_image did not come back either: look at the logs now"
  echo "WARNING: database migrations of the failed release may have run; the database was not rolled back (docs/RUNBOOK.md)" >&2
  [ "$upgraded" = 0 ] || echo "WARNING: the databases were upgraded for the failed release. If the upgrade added a column and the previous release was built before rollbacks allowed that (December 2026), it cannot start: fix forward" >&2
}

clean_up() { # keep the current and previous release folders and images of THIS app only
  [ "$SOURCE" = upload ] || return 0
  local keep_image keep_prev keep dir name ref repo=$IMAGE
  keep_image=$(state_get CURRENT_IMAGE) keep_prev=$(state_get PREVIOUS_IMAGE)
  keep=" $(state_get CURRENT_REVISION | cut -c1-12) $(state_get PREVIOUS_REVISION | cut -c1-12) "
  for dir in "$APP_DIR"/releases/*/; do
    name=$(basename "$dir")
    [[ $name =~ ^[0-9a-f]{12}$ && $keep != *" $name "* ]] || continue
    rm -rf "${dir%/}" && say changed "removed old release folder $name"
  done
  [[ ${IMAGE##*/} != *:* ]] || repo=${IMAGE%:*}
  while read -r ref; do
    name=${ref##*:}
    [[ ${ref%:*} == "$repo" && $name =~ ^[0-9a-f]{12}$ && $keep != *" $name "* ]] || continue
    [ "$ref" != "$keep_image" ] && [ "$ref" != "$keep_prev" ] || continue
    if docker image rm "$ref" >/dev/null 2>&1; then say changed "removed old image $ref"; fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' "$repo" 2>/dev/null || true)
}

up() {
  preflight
  attempt fetch_code
  [ "$rc" = 0 ] || { restore_files; exit 1; }
  attempt settings
  [ "$rc" = 0 ] || { restore_files; exit 1; }
  # not through "attempt": its subshell would lose the "upgraded" flag
  upgrade_databases || { restore_files; exit 1; }
  attempt containers
  [ "$rc" = 0 ] || { restore_release; exit 1; }
  record_release
  web
  verify
  clean_up
  echo
  echo "$APP_NAME is deployed at https://$DOMAIN"
}

rollback() { # previous image and files; nginx is not touched
  [ "$SOURCE" = upload ] || { echo "rollback needs SOURCE=upload" >&2; exit 1; }
  [ -n "$prev_image" ] && [ -n "$prev_rev" ] || { echo "there is no previous release to go back to" >&2; exit 1; }
  docker image inspect "$prev_image" >/dev/null 2>&1 || { echo "the previous image $prev_image is not on this server" >&2; exit 1; }
  local dir=$APP_DIR/releases/${prev_rev:0:12}
  [ -f "$dir/$COMPOSE_FILE" ] || { echo "the previous release folder $dir is missing" >&2; exit 1; }
  step "rollback to $prev_image"
  attempt install_release "$dir"
  [ "$rc" = 0 ] || { restore_files; exit 1; }
  run_image=$prev_image
  attempt containers
  [ "$rc" = 0 ] || { restore_release; exit 1; }
  write_state "$prev_image" "$prev_rev" "$cur_image" "$cur_rev"
  clean_up
  echo
  echo "$APP_NAME is back on $prev_image. The database was NOT rolled back (docs/RUNBOOK.md)."
}

case $cmd in
  check) preflight || true; echo; echo "ok $ok, missing $bad"; [ "$bad" = 0 ] ;;
  plan) preflight || true; fetch_code; settings; upgrade_databases; containers; web; verify ;;
  up) up ;;
  rollback) rollback ;;
  down)
    [ -z "$cur_image" ] || export APP_IMAGE=$cur_image
    "${compose[@]}" down; echo "stopped $APP_NAME. Its data volume and nginx site are kept." ;;
esac
