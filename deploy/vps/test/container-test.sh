#!/usr/bin/env bash
# Acceptance test of vps-setup.sh and app-deploy.sh in a throw-away Ubuntu container. No server is contacted
# (apt downloads packages into the container). From PowerShell at the repository root:
#
#   docker run --rm -v "${PWD}/deploy:/src:ro" ubuntu:24.04 bash /src/vps/test/container-test.sh
#
# It rewrites system files, so it refuses to run outside a container. Exit is non-zero on any failure.
set -euo pipefail
[ -e /.dockerenv ] || { echo "run this only inside a Docker container" >&2; exit 2; }

work=$(mktemp -d)
cp -r /src "$work/deploy"
find "$work/deploy" -type f -exec sed -i 's/\r$//' {} +
vps=$work/deploy/vps
all=$work/all.log
out=""
fails=0
passes=0
export VPS_SETUP_CONTAINER=1 SSH_CONNECTION="198.51.100.1 5000 203.0.113.1 22"

ok() { passes=$((passes + 1)); echo "  ok    $1"; }
bad() { fails=$((fails + 1)); echo "  FAIL  $1"; printf '%s\n' "$out" | tail -25 | sed 's/^/        | /'; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
run() { # expected exit status, description, command...
  local want=$1 what=$2 rc
  shift 2
  set +e; out=$("$@" 2>&1); rc=$?; set -e
  printf '$ %s\n%s\n' "$*" "$out" >>"$all"
  if [ "$rc" = "$want" ]; then ok "$what (exit $rc)"; else bad "$what: expected exit $want, got $rc"; fi
}
has() { grep -qF -- "$1" <<<"$out"; }
hasnt() { ! grep -qF -- "$1" <<<"$out"; }
line_of() { grep -nF -- "$1" <<<"$out" | head -1 | cut -d: -f1; }
before() { local a b; a=$(line_of "$1"); b=$(line_of "$2"); [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; }
snapshot() { # everything the scripts may write: content, modes, links, installed packages
  {
    # /var/www does not exist at first, which find reports as an error
    find /etc /opt /var/www /root -xdev \( -type f -o -type l -o -type d \) -printf '%y %m %p %l\n' 2>/dev/null | sort || true
    find /etc /opt /var/www /root -xdev -type f -exec sha256sum {} + 2>/dev/null | sort || true
    dpkg-query -W
    ls /swapfile 2>/dev/null || true
  } >"$1"
}
unchanged() { snapshot "$work/after"; diff "$work/before" "$work/after" >"$work/diff" || { out=$(cat "$work/diff"); return 1; }; }

echo "== test prerequisite: an SSH server, so that sshd -T answers as on a real machine"
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server >/dev/null 2>&1
mkdir -p /run/sshd /root/.ssh

echo "== vps-setup.sh: usage and blockers"
run 2 "no argument is bad usage" bash "$vps/vps-setup.sh"
run 2 "unknown command is bad usage" bash "$vps/vps-setup.sh" wipe

printf 'Match User root\n    ForceCommand /usr/local/sbin/ssh-session-gate\n' >/etc/ssh/sshd_config.d/00-gate.conf
snapshot "$work/before"
run 1 "ForceCommand blocks apply" bash "$vps/vps-setup.sh" apply
check "it says why" has ForceCommand
check "ForceCommand: nothing changed" unchanged
rm /etc/ssh/sshd_config.d/00-gate.conf

echo 'no-pty,command="/bin/false" ssh-ed25519 AAAA test' >/root/.ssh/authorized_keys
snapshot "$work/before"
run 1 "command= in authorized_keys blocks apply" bash "$vps/vps-setup.sh" apply
check "command=: nothing changed" unchanged
echo 'ssh-ed25519 AAAA test' >/root/.ssh/authorized_keys

mkdir -p /etc/docker
echo '{"log-driver":"journald"}' >/etc/docker/daemon.json
snapshot "$work/before"
run 1 "a different daemon.json blocks apply" bash "$vps/vps-setup.sh" apply
check "daemon.json: nothing changed" unchanged
rm -r /etc/docker

echo "== vps-setup.sh: plan, apply, apply again"
snapshot "$work/before"
run 0 "plan" bash "$vps/vps-setup.sh" plan
check "plan changes nothing" unchanged
check "plan allows SSH before enabling the firewall" before "ufw allow 22/tcp" "ufw --force enable"
check "plan lists packages first" before "apt install" "ufw allow 22/tcp"
mv /.dockerenv /.dockerenv.off
run 0 "plan without /.dockerenv" bash "$vps/vps-setup.sh" plan
check "the container switch is ignored outside a container" hasnt "skipped in a container"
mv /.dockerenv.off /.dockerenv
run 1 "check before apply reports missing things" bash "$vps/vps-setup.sh" check
check "with no Docker, Ubuntu's Docker packages are wanted" has "apt install docker.io docker-compose-v2"

echo "== vps-setup.sh: a server that already has Docker from Docker's own repository (stand-in docker command)"
ce=$work/ce
mkdir -p "$ce"
printf '#!/bin/sh\n[ "$1 $2" = "compose version" ]\n' >"$ce/docker"
chmod +x "$ce/docker"
run 0 "plan with an existing Docker" env PATH="$ce:$PATH" bash "$vps/vps-setup.sh" plan
check "it is kept" has "already installed: kept"
check "docker.io is not planned" hasnt "docker.io"
check "docker-compose-v2 is not planned" hasnt "docker-compose-v2"
run 0 "apply with an existing Docker" env PATH="$ce:$PATH" bash "$vps/vps-setup.sh" apply
check "the other packages are installed" bash -c 'dpkg -s nginx certbot ufw unattended-upgrades >/dev/null'
check "docker.io is not installed" bash -c '! dpkg -s docker.io >/dev/null 2>&1'
check "docker-compose-v2 is not installed" bash -c '! dpkg -s docker-compose-v2 >/dev/null 2>&1'
check "log rotation is still configured" test -f /etc/docker/daemon.json
run 0 "second apply with an existing Docker" env PATH="$ce:$PATH" bash "$vps/vps-setup.sh" apply
check "nothing changes" hasnt "changed "
printf '#!/bin/sh\nexit 1\n' >"$ce/docker"
snapshot "$work/before"
run 1 "another Docker without compose is a blocker" env PATH="$ce:$PATH" bash "$vps/vps-setup.sh" apply
check "and nothing changes" unchanged
rm -r "$ce"

echo "== vps-setup.sh: a server without Docker"
run 0 "apply" bash "$vps/vps-setup.sh" apply
check "Ubuntu's Docker and compose are installed" docker compose version
check "apply allows SSH before enabling the firewall" before "ufw allow 22/tcp" "ufw --force enable"
check "nginx -t passes" nginx -t -q
check "default site link removed" test ! -e /etc/nginx/sites-enabled/default
check "reject-unknown site enabled" test -L /etc/nginx/sites-enabled/00-reject-unknown
check "renewal hook is mode 755" test "$(stat -c %a /etc/letsencrypt/renewal-hooks/deploy/reload-nginx)" = 755
check "swap file is 2 GB, mode 600" test "$(stat -c '%s %a' /swapfile)" = "2147483648 600"
check "one fstab line for the swap file" test "$(grep -c '^/swapfile ' /etc/fstab)" = 1
check "tools installed" test -f /opt/vps/app-deploy.sh -a -f /opt/vps/vps-setup.sh -a -f /opt/vps/ports.reserved -a -f /opt/vps/apps/people-pulse.conf
check "tool files are mode 644, folders 755" test "$(stat -c %a /opt/vps /opt/vps/apps /opt/vps/app-deploy.sh /opt/vps/apps/people-pulse.conf | tr '\n' ' ')" = "755 755 644 644 "

snapshot "$work/before"
run 0 "second apply" bash "$vps/vps-setup.sh" apply
check "second apply reports no change" hasnt "changed "
check "second apply changes nothing" unchanged
run 0 "check after apply" bash "$vps/vps-setup.sh" check

echo "== vps-setup.sh: install-tools converts CRLF"
cp -r "$vps" "$work/crlf"
sed -i 's/$/\r/' "$work/crlf/ports.reserved" "$work/crlf/apps/people-pulse.conf"
snapshot "$work/before"
run 0 "install-tools from CRLF files" bash "$work/crlf/vps-setup.sh" install-tools
check "installed files stay LF and unchanged" unchanged

echo "== vps-setup.sh: the real firewall and service calls, with stub commands"
setup_stubs=$work/setup-stubs
mkdir -p "$setup_stubs" "$work/st"
cat >"$setup_stubs/ufw" <<EOF
#!/bin/sh
echo "ufw \$*" >>$work/st/calls
case "\$*" in
  "show added") cat $work/st/rules 2>/dev/null ;;
  status) [ -f $work/st/on ] && echo "Status: active" || echo "Status: inactive" ;;
  "allow "*) echo "ufw \$*" >>$work/st/rules ;;
  "--force enable") : >$work/st/on ;;
esac
EOF
cat >"$setup_stubs/systemctl" <<EOF
#!/bin/sh
echo "systemctl \$*" >>$work/st/calls
case "\$1" in
  is-enabled | is-active) [ -f "$work/st/unit-\$3" ] ;;
  enable) : >"$work/st/unit-\$3" ;;
esac
EOF
cat >"$setup_stubs/swapon" <<EOF
#!/bin/sh
case "\$1" in
  --show*) [ -f $work/st/swap ] && echo /swapfile ;;
  *) echo "swapon \$*" >>$work/st/calls; : >$work/st/swap ;;
esac
exit 0
EOF
printf '#!/bin/sh\necho "sysctl $*" >>%s/st/calls\n' "$work" >"$setup_stubs/sysctl"
chmod +x "$setup_stubs"/*
rm /etc/sysctl.d/99-vps-swappiness.conf /etc/docker/daemon.json
real() { env -u VPS_SETUP_CONTAINER PATH="$setup_stubs:$PATH" SSH_CONNECTION="198.51.100.1 5000 203.0.113.1 2222" bash "$vps/vps-setup.sh" "$1"; }
run 0 "apply (stubbed services)" real apply
out=$(cat "$work/st/calls")
check "the sshd port is allowed before enable" before "ufw allow 22/tcp" "ufw --force enable"
check "the session's SSH port is allowed before enable" before "ufw allow 2222/tcp" "ufw --force enable"
check "SSH is allowed before 80" before "ufw allow 2222/tcp" "ufw allow 80/tcp"
check "the firewall is never reset" hasnt "reset"
check "swap turned on" has "swapon /swapfile"
check "docker restarted because daemon.json was written" has "systemctl restart docker"
: >"$work/st/calls"
run 0 "second apply (stubbed services)" real apply
check "second apply reports no change" hasnt "changed "
out=$(cat "$work/st/calls")
check "docker is not restarted again" hasnt "restart docker"
check "no firewall rule is added again" hasnt "ufw allow"
run 0 "check (stubbed services)" real check

echo "== app-deploy.sh with stub docker, certbot, systemctl, curl, ss, getent (and sleep)"
stubs=$work/stubs
s=$work/docker
mkdir -p "$stubs" "$s"
cat >"$stubs/docker" <<EOF
#!/bin/sh
echo "docker \$*" >>$s/calls
case "\$1 \$2" in
  "image inspect") grep -qx "\$3" $s/images ;;
  "image ls") grep "^\$5:" $s/images || true ;;
  "image rm") sed -i "\\|^\$3\\\$|d" $s/images ;;
  "compose version") ;;
  "compose -p")
    case " \$* " in
      *" up "*)
        grep -qx "\$APP_IMAGE" $s/broken 2>/dev/null && { echo "compose: cannot start" >&2; exit 1; }
        echo "\$APP_IMAGE" >$s/running ;;
      *" down "*) rm -f $s/running ;;
    esac ;;
  "ps --filter") [ -f $s/running ] && echo "127.0.0.1:3200->3000/tcp" ;;
  *) echo "unexpected docker call: \$*" >&2; exit 1 ;;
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
domain=""
while [ $# -gt 0 ]; do [ "$1" = -d ] && [ -z "$domain" ] && domain=$2; shift; done
mkdir -p "/etc/letsencrypt/live/$domain"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$domain" -keyout "/etc/letsencrypt/live/$domain/privkey.pem" -out "/etc/letsencrypt/live/$domain/fullchain.pem" 2>/dev/null
EOF
printf '#!/bin/sh\nexit 0\n' >"$stubs/systemctl"
printf '#!/bin/sh\nexit 0\n' >"$stubs/ss"
printf '#!/bin/sh\nexit 0\n' >"$stubs/sleep"
printf '#!/bin/sh\necho "203.0.113.1 STREAM teluguvoter.com"\n' >"$stubs/getent"
chmod +x "$stubs"/*
export PATH="$stubs:$PATH"

app=/opt/apps/people-pulse
conf=/opt/vps/apps/people-pulse.conf
deploy() { bash /opt/vps/app-deploy.sh "$conf" "$@"; }
rev() { printf "$1%.0s" $(seq 40); }
sha() { rev "$1" | cut -c1-12; }
img() { echo "people-pulse:$(sha "$1")"; }
upload() { # one letter a-f: what the pipeline does (release files, image on the server)
  local d
  d=$app/releases/$(sha "$1")
  mkdir -p "$d/deploy"
  cp "$work/deploy/docker-compose.staging.yml" "$work/deploy/staging.env.example" "$d/deploy/"
  echo "# release $1" >>"$d/deploy/docker-compose.staging.yml"
  rev "$1" >"$d/REVISION"
  grep -qx "$(img "$1")" "$s/images" || img "$1" >>"$s/images"
}
up() { deploy up --from "$app/releases/$(sha "$1")" --image "$(img "$1")"; }
state() { sed -n "s/^$1=//p" "$app/release.env"; }
installed() { tail -1 "$app/deploy/docker-compose.staging.yml"; }
printf 'people-pulse:staging\nother-app:abcdef012345\n' >"$s/images"

run 0 "release prints nothing before the first deploy" deploy release
check "no output" test -z "$out"
run 1 "up without --from and no release stops" deploy up
upload a
snapshot "$work/before"
run 0 "plan --from" deploy plan --from "$app/releases/$(sha a)" --image "$(img a)"
check "plan changes nothing" unchanged
run 1 "an image that is not on the server is refused" deploy up --from "$app/releases/$(sha a)" --image people-pulse:000000000000
check "and never pulled" test "$(grep -c '^docker pull' "$s/calls")" = 0
check "and nothing is installed" test ! -e "$app/deploy/docker-compose.staging.yml"
run 2 "--from outside releases/ is refused" deploy up --from /tmp
run 2 "--from with .. is refused" deploy up --from "$app/releases/.."
run 2 "--from is for plan and up only" deploy rollback --from "$app/releases/$(sha a)"

run 0 "first up --from" up a
check "current is a" test "$(state CURRENT_IMAGE)" = "$(img a)"
check "current revision is the full commit" test "$(state CURRENT_REVISION)" = "$(rev a)"
check "no previous yet" test -z "$(state PREVIOUS_IMAGE)"
check "settings file is mode 600" test "$(stat -c %a "$app/deploy/staging.env")" = 600
check "two secrets generated" test "$(grep -cE '^CIVIC_(DEV_MASTER|BACKUP)_KEY=[0-9a-f]{64}$' "$app/deploy/staging.env")" = 2
cp "$app/deploy/staging.env" "$work/secrets"
check "nginx -t passes with the app site and the reject site" nginx -t -q
run 1 "rollback with no previous release stops" deploy rollback

upload b
run 0 "second release" up b
check "current is b, previous is a" test "$(state CURRENT_IMAGE) $(state PREVIOUS_IMAGE)" = "$(img b) $(img a)"
run 0 "redeploying the current image" up b
check "previous is still a" test "$(state PREVIOUS_IMAGE)" = "$(img a)"

cp /etc/nginx/sites-available/people-pulse "$work/site"
run 0 "rollback" deploy rollback
check "current and previous are swapped" test "$(state CURRENT_IMAGE) $(state PREVIOUS_IMAGE)" = "$(img a) $(img b)"
check "a's compose file is back" test "$(installed)" = "# release a"
check "a is running" test "$(cat "$s/running")" = "$(img a)"
check "nginx site untouched" cmp -s "$work/site" /etc/nginx/sites-available/people-pulse
run 0 "up b again" up b

upload c
img c >"$s/unhealthy"
run 1 "unhealthy release fails" up c
check "it warns about migrations" has "migrations"
check "record unchanged (b, previous a)" test "$(state CURRENT_IMAGE) $(state PREVIOUS_IMAGE)" = "$(img b) $(img a)"
check "b is running again" test "$(cat "$s/running")" = "$(img b)"
check "b's compose file is back" test "$(installed)" = "# release b"
rm "$s/unhealthy"
img c >"$s/broken"
run 1 "a release whose containers cannot start fails" up c
check "b is running" test "$(cat "$s/running")" = "$(img b)"
check "record unchanged" test "$(state CURRENT_IMAGE)" = "$(img b)"
rm "$s/broken"
img a >"$s/unhealthy"
run 1 "rollback to an unhealthy release fails" deploy rollback
check "b stays current and running" test "$(state CURRENT_IMAGE) $(cat "$s/running")" = "$(img b) $(img b)"
check "b's compose file is back" test "$(installed)" = "# release b"
rm "$s/unhealthy"

run 0 "third good release" up c
check "only current and previous release folders are kept" test "$(ls "$app/releases" | tr '\n' ' ')" = "$(sha b) $(sha c) "
check "a's image is removed" test "$(grep -cx "$(img a)" "$s/images")" = 0
check "b, c, the staging tag and other apps' images are kept" test "$(grep -cxE "$(img b)|$(img c)|people-pulse:staging|other-app:abcdef012345" "$s/images")" = 4
run 0 "up without --from reuses the current release" deploy up
check "previous is still b" test "$(state CURRENT_IMAGE) $(state PREVIOUS_IMAGE)" = "$(img c) $(img b)"
run 0 "release prints the record" deploy release
check "it has the current image" has "CURRENT_IMAGE=$(img c)"
run 0 "check (two arguments)" deploy check
run 0 "down" deploy down
check "secrets unchanged across all runs" cmp -s "$work/secrets" "$app/deploy/staging.env"

echo "== app-deploy.sh: lock, ports, settings"
exec 7>/var/lock/app-deploy.lock
flock 7
run 1 "a second deploy is refused while one runs" deploy up
run 1 "rollback too" deploy rollback
exec 7>&-

variant() { # name, then sed expressions on the people-pulse settings
  local f=/opt/vps/apps/$1.conf
  shift
  sed -e "s/^APP_NAME=.*/APP_NAME=$(basename "$f" .conf)/" "$@" "$conf" >"$f"
}
variant squatter -e 's/^PORT=.*/PORT=3190/' -e 's/^DOMAIN=.*/DOMAIN=squatter.example.com/'
run 1 "a reserved port is refused" bash /opt/vps/app-deploy.sh /opt/vps/apps/squatter.conf check
check "it names the owner" has "reserved for deals4americans"
variant squatter -e 's/^DOMAIN=.*/DOMAIN=squatter.example.com/'
run 1 "a port used by another settings file is refused" bash /opt/vps/app-deploy.sh /opt/vps/apps/squatter.conf check
check "it names the file" has "PORT=3200 in people-pulse.conf"
variant squatter -e 's/^PORT=.*/PORT=3400/'
run 1 "a domain used by another settings file is refused" bash /opt/vps/app-deploy.sh /opt/vps/apps/squatter.conf check
check "it names the file" has "DOMAIN=teluguvoter.com in people-pulse.conf"
variant squatter -e 's|^COMPOSE_FILE=.*|COMPOSE_FILE=/etc/passwd|'
run 2 "an absolute COMPOSE_FILE is refused" bash /opt/vps/app-deploy.sh /opt/vps/apps/squatter.conf check
variant squatter -e 's|^ENV_EXAMPLE=.*|ENV_EXAMPLE=../x|'
run 2 "ENV_EXAMPLE with .. is refused" bash /opt/vps/app-deploy.sh /opt/vps/apps/squatter.conf check
rm /opt/vps/apps/squatter.conf
cp "$conf" /opt/vps/apps/wrong-name.conf
run 2 "the file name must equal APP_NAME" bash /opt/vps/app-deploy.sh /opt/vps/apps/wrong-name.conf check
rm /opt/vps/apps/wrong-name.conf
variant gitapp -e '/^SOURCE=/d' -e 's/^PORT=.*/PORT=3500/' -e 's/^DOMAIN=.*/DOMAIN=git.example.com/' -e 's/^BUILD=.*/BUILD=1/' -e 's|^APP_DIR=.*|APP_DIR=/opt/apps/gitapp|' -e 's|^ENV_FILE=.*|ENV_FILE=/opt/apps/gitapp/.env|'
run 0 "SOURCE=git (the default) still plans a clone" bash /opt/vps/app-deploy.sh /opt/vps/apps/gitapp.conf plan
check "git clone planned" has "git clone"
run 2 "--from is refused for SOURCE=git" bash /opt/vps/app-deploy.sh /opt/vps/apps/gitapp.conf up --from /opt/apps/gitapp/releases/x
rm /opt/vps/apps/gitapp.conf

out=""
leaked=0
while IFS='=' read -r key value; do
  case $key in CIVIC_DEV_MASTER_KEY | CIVIC_BACKUP_KEY) ! grep -qF "$value" "$all" "$s/calls" || leaked=1 ;; esac
done <"$app/deploy/staging.env"
check "no secret value appears in any output or docker call" test $leaked = 0

echo
echo "passed $passes, failed $fails"
[ "$fails" = 0 ]
