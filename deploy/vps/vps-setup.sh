#!/usr/bin/env bash
# Prepare a fresh Ubuntu VPS to run Docker Compose web apps behind nginx and Let's Encrypt. Run ON the server, as root.
# The apps themselves are deployed with app-deploy.sh. No users are created and the SSH server is not changed.
#
#   bash vps-setup.sh check          report what is in place; changes nothing; exit 0 only if everything is
#   bash vps-setup.sh plan           print what "apply" would do, in order; changes nothing
#   bash vps-setup.sh apply          do it; safe to run again
#   bash vps-setup.sh install-tools  only copy this script, app-deploy.sh, ports.reserved and apps/*.conf to /opt/vps
#
# Exit 1 on a blocker (nothing is changed), 2 on bad usage.
# VPS_SETUP_CONTAINER=1 (honoured only inside a Docker container) prints but skips ufw, swapon and systemctl.
set -euo pipefail
umask 022

usage() { echo "usage: bash vps-setup.sh check|plan|apply|install-tools" >&2; exit 2; }
[ $# -eq 1 ] || usage
mode=$1
case $mode in check | plan | apply | install-tools) ;; *) usage ;; esac

src=$(cd "$(dirname "$0")" && pwd)
dest=/opt/vps
container=0
if [ "${VPS_SETUP_CONTAINER:-}" = 1 ] && [ -e /.dockerenv ]; then container=1; fi

packages=(nginx certbot openssl curl ufw unattended-upgrades ca-certificates)
# Ubuntu's Docker, installed only when there is no working Docker: it conflicts with Docker's own (docker-ce) packages
docker_packages=(docker.io docker-compose-v2)
daemon_json='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}'
auto_upgrades='APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";'
reject_site='# managed by vps-setup.sh: requests for a name no app serves are refused
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    return 444;
}
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name _;
    ssl_reject_handshake on;
}'
renew_hook='#!/bin/sh
# managed by vps-setup.sh: use a renewed certificate
nginx -t -q && systemctl reload nginx'

missing=0
say() { printf '%-8s %s\n' "$1" "$2"; }
# Called for an item that is not in place. True only in apply mode (and install-tools): the caller then does it.
todo() {
  case $mode in
    check) missing=$((missing + 1)); say missing "$1"; return 1 ;;
    plan) say would "$1"; return 1 ;;
    *) return 0 ;;
  esac
}
skipped() { say would "$1 (skipped in a container)"; }
same_file() { # path content mode
  [ -f "$1" ] && [ "$(stat -c %a "$1")" = "$3" ] && cmp -s "$1" <(printf '%s\n' "$2")
}
put_file() { # path content mode
  local tmp
  mkdir -p "$(dirname "$1")"
  tmp=$(mktemp "$1.XXXXXX")
  printf '%s\n' "$2" >"$tmp"
  chmod "$3" "$tmp"
  mv "$tmp" "$1"
}
squash() { tr -d ' \t\r\n'; }
installed() { [ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true)" = installed ]; }
compose_works() { docker compose version >/dev/null 2>&1; }

# ---- blockers: all tested before anything is changed -------------------------------------------------------------
ssh_ports=()
blocked=0
block() { blocked=$((blocked + 1)); say BLOCKED "$1" >&2; }
blockers() {
  [ "$(id -u)" = 0 ] || { block "run as root"; return; }

  local os_id os_version
  os_id=$(. /etc/os-release && echo "${ID:-}")
  os_version=$(. /etc/os-release && echo "${VERSION_ID:-}")
  [ "$os_id" = ubuntu ] && dpkg --compare-versions "$os_version" ge 24.04 || block "needs Ubuntu 24.04 or newer (this is $os_id $os_version)"
  [ "$(uname -m)" = x86_64 ] || block "needs x86_64 (this is $(uname -m))"

  local sshd_bin settings="" forced keys
  sshd_bin=$(command -v sshd || echo /usr/sbin/sshd)
  if settings=$("$sshd_bin" -T -C user=root,host=localhost,addr=127.0.0.1 2>/dev/null); then
    forced=$(awk '$1 == "forcecommand" { $1 = ""; sub(/^ /, ""); print }' <<<"$settings")
    [ -z "$forced" ] || [ "$forced" = none ] || block "SSH forces a command for root (ForceCommand $forced): nothing is touched. Remove or change that gate yourself first."
  else
    block "cannot read the SSH server settings (sshd -T), so a ForceCommand gate cannot be ruled out"
  fi
  for keys in /root/.ssh/authorized_keys /root/.ssh/authorized_keys2; do
    [ -f "$keys" ] || continue
    if grep -v '^[[:space:]]*#' "$keys" | grep -iE '(^|[,[:space:]])command=' >/dev/null; then
      block "$keys has a command= entry: nothing is touched. Remove that restriction yourself first."
    fi
  done

  # every port sshd listens on, plus the one this session came in on
  local from_sshd from_session=""
  from_sshd=$(awk '$1 == "port" { print $2 } $1 == "listenaddress" { n = split($2, a, ":"); if (n > 1) print a[n] }' <<<"$settings")
  [ -z "${SSH_CONNECTION:-}" ] || from_session=$(awk '{ print $4 }' <<<"$SSH_CONNECTION")
  mapfile -t ssh_ports < <(printf '%s\n' "$from_sshd" "$from_session" | grep -E '^[0-9]+$' | sort -un)
  [ "${#ssh_ports[@]}" -gt 0 ] || block "cannot determine the SSH port"

  if [ -e /etc/docker/daemon.json ] && [ "$(squash </etc/docker/daemon.json)" != "$(squash <<<"$daemon_json")" ]; then
    block "/etc/docker/daemon.json exists with different content: merge the log settings by hand or move it away"
  fi

  if ! compose_works && command -v docker >/dev/null && ! installed docker.io; then
    block "Docker is installed but not from Ubuntu, and 'docker compose' does not work: add its compose plugin yourself (docker-compose-plugin)"
  fi
}

check_sources() {
  local f
  for f in vps-setup.sh app-deploy.sh ports.reserved; do
    [ -f "$src/$f" ] || block "$src/$f is missing"
  done
}

# ---- tooling in /opt/vps -----------------------------------------------------------------------------------------
install_tools() {
  local d f conf tmp
  for d in "$dest" "$dest/apps"; do
    if [ -d "$d" ] && [ "$(stat -c %a "$d")" = 755 ]; then say ok "directory $d"
    elif todo "directory $d (755)"; then mkdir -p "$d"; chmod 755 "$d"; say changed "directory $d"; fi
  done
  local files=(vps-setup.sh app-deploy.sh ports.reserved)
  for conf in "$src"/apps/*.conf; do
    [ ! -e "$conf" ] || files+=("apps/$(basename "$conf")")
  done
  for f in "${files[@]}"; do
    if [ -f "$dest/$f" ] && [ "$(stat -c %a "$dest/$f")" = 644 ] && cmp -s "$dest/$f" <(sed 's/\r$//' "$src/$f"); then say ok "$dest/$f"
    elif todo "install $dest/$f"; then
      tmp=$(mktemp "$dest/$f.XXXXXX")
      sed 's/\r$//' "$src/$f" >"$tmp"
      chmod 644 "$tmp"
      mv "$tmp" "$dest/$f"
      say changed "$dest/$f"
    fi
  done
}

# ---- 1 packages --------------------------------------------------------------------------------------------------
setup_packages() {
  local p want=() list=("${packages[@]}")
  if compose_works; then say ok "Docker with compose is already installed: kept as it is"
  else list=("${docker_packages[@]}" "${list[@]}"); fi
  for p in "${list[@]}"; do
    installed "$p" || want+=("$p")
  done
  if [ "${#want[@]}" = 0 ]; then say ok "packages ${list[*]}"
  elif todo "apt install ${want[*]}"; then
    apt-get -o DPkg::Lock::Timeout=300 update -q
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q "${want[@]}"
    say changed "installed ${want[*]}"
  fi
}

# ---- 2 firewall: SSH is allowed before anything is denied or enabled. Existing rules are never reset. -------------
ufw_allows() { # port
  local rules
  command -v ufw >/dev/null || return 1
  rules=$(ufw show added 2>/dev/null || true)
  grep -E "^ufw (allow|limit)( in)? $1(/tcp)?( comment .*)?\$" <<<"$rules" >/dev/null
}
setup_firewall() {
  local port
  for port in "${ssh_ports[@]}" 80 443; do
    if [ $container = 1 ]; then skipped "ufw allow $port/tcp"
    elif ufw_allows "$port"; then say ok "ufw allows $port/tcp"
    elif todo "ufw allow $port/tcp"; then ufw allow "$port/tcp" >/dev/null; say changed "ufw allow $port/tcp"; fi
  done
  if [ $container = 1 ]; then
    skipped "ufw default deny incoming"
    skipped "ufw --force enable"
    return 0
  fi
  if grep -qE '^DEFAULT_INPUT_POLICY="?(DROP|REJECT)"?' /etc/default/ufw 2>/dev/null; then say ok "ufw denies other incoming traffic"
  elif todo "ufw default deny incoming"; then ufw default deny incoming >/dev/null; say changed "ufw default deny incoming"; fi
  local status=""
  ! command -v ufw >/dev/null || status=$(ufw status 2>/dev/null || true)
  if [[ $status == *"Status: active"* ]]; then say ok "ufw is enabled"
  elif todo "ufw --force enable"; then ufw --force enable >/dev/null; say changed "ufw enabled"; fi
}

# ---- 3 swap ------------------------------------------------------------------------------------------------------
active_swap() { # names of active swap areas; a container only sees the host's, so it reports none
  [ $container = 1 ] || swapon --show=NAME --noheadings 2>/dev/null || true
}
is_swap_file() { [ -f /swapfile ] && [ "$(dd if=/swapfile bs=1 skip=4086 count=10 2>/dev/null | tr -d '\0')" = SWAPSPACE2 ]; }
turn_swap_on() {
  if [ $container = 1 ]; then skipped "swapon /swapfile"
  elif todo "swapon /swapfile"; then swapon /swapfile; say changed "swapon /swapfile"; fi
}
setup_swap() {
  local ours=0 active free_kb
  active=$(active_swap)
  if [ -n "$active" ]; then
    say ok "swap is active"
    ! grep -qx /swapfile <<<"$active" || ours=1
  elif is_swap_file; then
    ours=1
    say ok "/swapfile exists"
    turn_swap_on
  elif [ -e /swapfile ]; then
    say warn "/swapfile exists but is not a swap file: left alone, no swap set up"
  else
    free_kb=$(df --output=avail -k / | tail -1 | tr -d ' ')
    if [ "$free_kb" -lt $((4 * 1024 * 1024)) ]; then say warn "less than 4 GB free disk: no swap set up"
    else
      ours=1
      if todo "create a 2 GB /swapfile"; then
        rm -f /swapfile.new
        fallocate -l 2G /swapfile.new
        chmod 600 /swapfile.new
        mkswap /swapfile.new >/dev/null
        mv /swapfile.new /swapfile
        say changed "created /swapfile (2 GB)"
        turn_swap_on
      fi
    fi
  fi
  if [ $ours = 1 ]; then
    if grep -qE '^/swapfile[[:space:]]' /etc/fstab 2>/dev/null; then say ok "/swapfile is in /etc/fstab"
    elif todo "add /swapfile to /etc/fstab"; then
      [ ! -s /etc/fstab ] || [ -z "$(tail -c 1 /etc/fstab)" ] || echo >>/etc/fstab
      echo '/swapfile none swap sw 0 0' >>/etc/fstab
      say changed "added /swapfile to /etc/fstab"
    fi
  fi
  if same_file /etc/sysctl.d/99-vps-swappiness.conf 'vm.swappiness=10' 644; then say ok "vm.swappiness=10"
  elif todo "set vm.swappiness=10"; then
    put_file /etc/sysctl.d/99-vps-swappiness.conf 'vm.swappiness=10' 644
    [ $container = 1 ] || sysctl -q -w vm.swappiness=10
    say changed "vm.swappiness=10"
  fi
}

# ---- 4 docker logs, 5 security updates ---------------------------------------------------------------------------
setup_docker_logs() {
  # a differing file is a blocker, so an existing one already has these settings
  if [ -e /etc/docker/daemon.json ]; then say ok "/etc/docker/daemon.json (log rotation)"
  elif todo "write /etc/docker/daemon.json, then restart docker"; then
    put_file /etc/docker/daemon.json "$daemon_json" 644
    say changed "/etc/docker/daemon.json"
    if [ $container = 1 ]; then skipped "systemctl restart docker"; else systemctl restart docker; say changed "restarted docker"; fi
  fi
}
setup_auto_upgrades() {
  local f=/etc/apt/apt.conf.d/20auto-upgrades
  if same_file "$f" "$auto_upgrades" 644; then say ok "automatic security updates"
  elif todo "turn on automatic security updates ($f, no automatic reboot)"; then
    put_file "$f" "$auto_upgrades" 644
    say changed "$f"
  fi
}

# ---- 6 nginx: refuse unknown names -------------------------------------------------------------------------------
setup_nginx() {
  local site=/etc/nginx/sites-available/00-reject-unknown
  local link=/etc/nginx/sites-enabled/00-reject-unknown
  local default=/etc/nginx/sites-enabled/default
  if same_file "$site" "$reject_site" 644 && [ -L "$link" ] && [ "$(readlink -f "$link")" = "$site" ] && [ ! -L "$default" ]; then
    say ok "nginx refuses unknown names"
    return 0
  fi
  todo "nginx site 00-reject-unknown, remove the sites-enabled/default link, nginx -t, reload" || return 0

  local backup old_link="" old_default=""
  backup=$(mktemp -d)
  [ ! -f "$site" ] || cp -p "$site" "$backup/site"
  [ ! -L "$link" ] || old_link=$(readlink "$link")
  [ ! -L "$default" ] || old_default=$(readlink "$default")
  mkdir -p /etc/nginx/sites-enabled
  put_file "$site" "$reject_site" 644
  ln -sfn "$site" "$link"
  [ ! -L "$default" ] || rm "$default"
  if ! nginx -t >/dev/null 2>&1; then
    nginx -t 2>&1 | tail -5 >&2 || true
    if [ -f "$backup/site" ]; then cp -p "$backup/site" "$site"; else rm -f "$site"; fi
    if [ -n "$old_link" ]; then ln -sfn "$old_link" "$link"; else rm -f "$link"; fi
    [ -z "$old_default" ] || ln -sfn "$old_default" "$default"
    rm -rf "$backup"
    echo "nginx refused the new site; the previous state is back" >&2
    exit 1
  fi
  rm -rf "$backup"
  say changed "nginx site 00-reject-unknown"
  if [ $container = 1 ]; then skipped "systemctl reload nginx"
  elif systemctl is-active --quiet nginx; then systemctl reload nginx; say changed "reloaded nginx"
  else systemctl start nginx; say changed "started nginx"; fi
}

# ---- 7 certificates, 8 folders, tools, services ------------------------------------------------------------------
enable_unit() {
  if [ $container = 1 ]; then skipped "systemctl enable --now $1"
  elif systemctl is-enabled --quiet "$1" 2>/dev/null && systemctl is-active --quiet "$1" 2>/dev/null; then say ok "$1 is enabled and running"
  elif todo "systemctl enable --now $1"; then systemctl enable --now "$1" >/dev/null; say changed "enabled $1"; fi
}
setup_renewal() {
  local hook=/etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  if same_file "$hook" "$renew_hook" 755; then say ok "$hook"
  elif todo "write $hook"; then put_file "$hook" "$renew_hook" 755; say changed "$hook"; fi
  enable_unit certbot.timer
}
setup_folders() {
  local d
  for d in /opt/apps /var/www/html; do
    if [ -d "$d" ]; then say ok "directory $d"
    elif todo "directory $d"; then mkdir -p "$d"; say changed "directory $d"; fi
  done
}

# ---- run ---------------------------------------------------------------------------------------------------------
if [ "$mode" = install-tools ]; then
  [ "$(id -u)" = 0 ] || block "run as root"
  check_sources
  [ $blocked = 0 ] || exit 1
  install_tools
  exit 0
fi

blockers
check_sources
[ $blocked = 0 ] || { echo "$blocked blocker(s); nothing was changed." >&2; exit 1; }

setup_packages
setup_firewall
setup_swap
setup_docker_logs
setup_auto_upgrades
setup_nginx
setup_renewal
setup_folders
install_tools
enable_unit docker
enable_unit nginx

if [ "$mode" = check ]; then
  echo
  echo "missing $missing"
  [ "$missing" = 0 ] || exit 1
fi
