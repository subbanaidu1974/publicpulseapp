#!/usr/bin/env bash
# One deploy script for every Docker Compose web app on this shared VPS (nginx + Let's Encrypt on the host).
# Run it ON the server, as root (the IONOS console works). Each app has a small settings file in apps/ (see
# apps/example.conf). It never touches another app's nginx file, certificate, containers or volumes.
#
#   bash app-deploy.sh apps/people-pulse.conf check      report what is ready and what is missing; changes nothing
#   bash app-deploy.sh apps/people-pulse.conf plan       print what "up" would do; changes nothing
#   bash app-deploy.sh apps/people-pulse.conf up         deploy or update this one app
#   bash app-deploy.sh apps/people-pulse.conf down       stop this app's containers (keeps its data volume)
#
# What "up" does, in order, stopping at the first problem:
#   1 preflight (tools, memory, port, DNS, no other site using the same name)
#   2 code: clone or fast-forward pull of the app's repository
#   3 settings file: made from the example once; listed secrets are filled with random values only if empty
#   4 containers: docker compose up -d --build, then wait until the app answers on its loopback port
#   5 nginx: this app's own site file, tested with nginx -t before every reload, the old file restored on failure
#   6 certificate: certbot (webroot) once, renewal is left to the server's existing certbot timer
#   7 verify: the public address answers over HTTPS; the other sites on this server still answer
# No secret is printed. Nothing is opened to the internet except through nginx on ports 80 and 443.
set -euo pipefail

# Step 2 may update the very folder this script lives in. Run from a private copy so a changed file cannot
# be read half old, half new while it runs.
if [ -z "${APP_DEPLOY_COPY:-}" ]; then
  self=$(mktemp) && cp "$0" "$self"
  APP_DEPLOY_COPY=1 exec bash "$self" "$@"
fi

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit "${1:-2}"; }
[ $# -eq 2 ] || usage
conf=$1
cmd=$2
case $cmd in check | plan | up | down) ;; *) usage ;; esac
[ -r "$conf" ] || { echo "cannot read $conf" >&2; exit 2; }

# ---- settings (plain KEY=value lines; only these names are read) -----------------------------------------------
APP_NAME= DOMAIN= WWW=1 PORT= REPO_URL= BRANCH=main APP_DIR= COMPOSE_FILE= ENV_FILE= ENV_EXAMPLE=
GEN_SECRETS= HEALTH_PATH=/healthz BLOCK_PATHS= MAX_BODY=4m WEBROOT=/var/www/html MIN_FREE_MB=600 OTHER_SITES=
BUILD=1 IMAGE=
while IFS='=' read -r key value; do
  case $key in '' | '#'*) continue ;; esac
  value=${value%$'\r'}
  value=${value#\"}; value=${value%\"}
  case $key in
    APP_NAME | DOMAIN | WWW | PORT | REPO_URL | BRANCH | APP_DIR | COMPOSE_FILE | ENV_FILE | ENV_EXAMPLE | GEN_SECRETS | HEALTH_PATH | BLOCK_PATHS | MAX_BODY | WEBROOT | MIN_FREE_MB | OTHER_SITES | BUILD | IMAGE)
      printf -v "$key" '%s' "$value" ;;
    *) echo "unknown setting $key in $conf" >&2; exit 2 ;;
  esac
done <"$conf"

need() { [ -n "${!1}" ] || { echo "$conf: $1 is required" >&2; exit 2; }; }
for v in APP_NAME DOMAIN PORT REPO_URL APP_DIR COMPOSE_FILE ENV_FILE; do need "$v"; done
[[ $APP_NAME =~ ^[a-z][a-z0-9-]*$ ]] || { echo "APP_NAME: lowercase letters, digits, dashes" >&2; exit 2; }
[[ $DOMAIN =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]] || { echo "DOMAIN looks wrong: $DOMAIN" >&2; exit 2; }
[[ $PORT =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || { echo "PORT must be 1024 to 65535" >&2; exit 2; }
[[ $APP_DIR == /* && $ENV_FILE == /* && $WEBROOT == /* ]] || { echo "APP_DIR, ENV_FILE and WEBROOT must be absolute paths" >&2; exit 2; }
[[ $BRANCH =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "BRANCH looks wrong" >&2; exit 2; }
[[ $BLOCK_PATHS =~ ^[A-Za-z0-9_/|.-]*$ ]] || { echo "BLOCK_PATHS: names like metrics|admin-private, no regex characters" >&2; exit 2; }

[ "$(id -u)" = 0 ] || { echo "run as root on the server" >&2; exit 2; }
site=/etc/nginx/sites-available/$APP_NAME
enabled=/etc/nginx/sites-enabled/$APP_NAME
marker="# managed by app-deploy.sh for $APP_NAME"
compose=(docker compose -p "$APP_NAME" -f "$APP_DIR/$COMPOSE_FILE")
names=("$DOMAIN"); [ "$WWW" = 1 ] && names+=("www.$DOMAIN")

ok=0 bad=0
say() { printf '%-8s %s\n' "$1" "$2"; }
pass() { ok=$((ok + 1)); say ok "$1"; }
fail() { bad=$((bad + 1)); say MISSING "$1"; }
step() { printf '\n== %s\n' "$1"; }
act() { if [ "$cmd" = plan ]; then say would "$*"; else "$@"; fi; }

# ---- 1 preflight ------------------------------------------------------------------------------------------------
preflight() {
  step "1 preflight for $APP_NAME ($DOMAIN, loopback port $PORT)"
  for t in docker nginx certbot git curl openssl; do command -v "$t" >/dev/null && pass "$t installed" || fail "$t not installed"; done
  docker compose version >/dev/null 2>&1 && pass "docker compose v2" || fail "docker compose v2"
  local free; free=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
  [ "$free" -ge "$MIN_FREE_MB" ] && pass "free memory ${free} MB (needs $MIN_FREE_MB)" || fail "free memory ${free} MB is under $MIN_FREE_MB"
  # the port must be free, or already held by this app's own container
  local holder; holder=$(ss -ltnH "sport = :$PORT" 2>/dev/null | head -1 || true)
  if [ -z "$holder" ]; then pass "port $PORT is free"
  elif docker ps --filter "label=com.docker.compose.project=$APP_NAME" --format '{{.Ports}}' 2>/dev/null | grep -q "127.0.0.1:$PORT->"; then pass "port $PORT is held by $APP_NAME itself (an update)"
  else fail "port $PORT is used by something else: pick another PORT"; fi
  # DNS: warn only. A wrong record makes the certificate request fail, which step 6 then reports.
  local have mine
  have=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1 {print $1}' || true)
  mine=$(ip -4 -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' ')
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
fetch_code() {
  step "2 code"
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
  local k
  for k in $GEN_SECRETS; do
    # fill only when the line is missing or empty; an existing value is never replaced
    if grep -qE "^$k=.+" "$ENV_FILE"; then say ok "$k already set"
    else
      sed -i "/^$k=/d" "$ENV_FILE"
      printf '%s=%s\n' "$k" "$(openssl rand -hex 32)" >>"$ENV_FILE"
      say changed "$k generated (value not shown). Copy it to a password manager if it protects backups."
    fi
  done
  if grep -Eq '^[A-Z0-9_]+=.*<[^<>@]*>' "$ENV_FILE"; then echo "$ENV_FILE still has <placeholder> values: fill or empty them" >&2; return 1; fi
}

# ---- 4 containers -----------------------------------------------------------------------------------------------
containers() {
  step "4 containers (compose project $APP_NAME)"
  if [ "$BUILD" = 1 ]; then
    act "${compose[@]}" up -d --build
  else
    # the image is built elsewhere (a developer machine or CI): use it, never build on this small server
    [ -n "$IMAGE" ] || { echo "BUILD=0 needs IMAGE=<name:tag> in $conf" >&2; return 1; }
    export APP_IMAGE=$IMAGE
    if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
      if [ "$cmd" = plan ]; then say would "pull $IMAGE (or it must be loaded first with: gunzip -c file.tar.gz | docker load)"
      else docker pull "$IMAGE" || { echo "image $IMAGE is not on this server: pull it or docker load it first" >&2; return 1; }; fi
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
  nginx -t 2>&1 | tail -5 >&2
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
  local code
  code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN$HEALTH_PATH" || true)
  [ "$code" = 200 ] && say ok "https://$DOMAIN$HEALTH_PATH answers 200" || { echo "https://$DOMAIN$HEALTH_PATH answered '$code'" >&2; return 1; }
  local o
  for o in $OTHER_SITES; do
    code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://$o/" || true)
    case $code in 2* | 3*) say ok "other site $o still answers ($code)" ;; *) say WARN "other site $o answered '$code': look at it now" ;; esac
  done
}

case $cmd in
  check) preflight || true; echo; echo "ok $ok, missing $bad"; [ "$bad" = 0 ] ;;
  plan) preflight || true; fetch_code; settings; containers; web; verify ;;
  up) preflight; fetch_code; settings; containers; web; verify; echo; echo "$APP_NAME is deployed at https://$DOMAIN" ;;
  down) "${compose[@]}" down; echo "stopped $APP_NAME. Its data volume and nginx site are kept." ;;
esac
