#!/usr/bin/env bash
# Replaces the certificate authority of the database server of mysql/setup.sh in three steps (S-272). Between the steps everything trusts what
# it has to, so each can be checked, and the step before it undone by restoring mysql/secrets from a copy.
#   bash mysql/rotate-ca.sh prepare   new authority; the app and the jobs trust the old and the new one (app restarted)
#   bash mysql/rotate-ca.sh switch    new server certificate, loaded without restarting MySQL, checked with the new authority alone
#   bash mysql/rotate-ca.sh finish    only the new authority is trusted (app restarted)
# Run from anywhere; APP_IMAGE must name the running release (or ../release.env does). DB_HOSTS (default "mysql") lists the host names of the
# certificate. A replica or a second database server needs its own certificate (mysql/server-cert.sh) between "prepare" and "finish".
set -euo pipefail
cd "$(dirname "$0")/.."
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
SERVICE="${DB_SERVICE:-mysql}"
read -r -a HOSTS <<<"${DB_HOSTS:-mysql}"
die() { echo "rotate-ca: $*" >&2; exit 1; }
S=mysql/secrets
[ -f $S/certs/ca.pem ] || die "$S/certs/ca.pem is missing"
if [ -z "${APP_IMAGE:-}" ] && [ -f ../release.env ]; then APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); fi
[ -n "${APP_IMAGE:-}" ] || die "APP_IMAGE is not set and ../release.env names no release: without it an older image could start"
export APP_IMAGE
export MSYS2_ARG_CONV_EXCL='/CN=;/var/lib/pulse;app:'
# the app keeps its own copy in its volume, and reads it when it starts
to_app() { "${DC[@]}" cp $S/certs/ca.pem app:/var/lib/pulse/db-ca.pem; "${DC[@]}" restart app; "${DC[@]}" up -d --wait app; }
reload() { "${DC[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -e "ALTER INSTANCE RELOAD TLS"'; }

case ${1:-} in
  prepare)
    [ ! -e $S/ca/next.key ] || die "a rotation is already open"
    umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -keyout $S/ca/next.key -out $S/ca/next.pem -days 825 -subj "/CN=people-pulse-db-ca-$(date -u +%Y%m%d)" 2>/dev/null
    cp -p $S/certs/ca.pem $S/ca/previous.pem
    cat $S/ca/previous.pem $S/ca/next.pem >$S/certs/ca.pem
    to_app
    echo "rotate-ca: both authorities are trusted. Next: rotate-ca.sh switch"
    ;;
  switch)
    [ -e $S/ca/next.key ] || die "run prepare first"
    cp -p $S/certs/ca.pem $S/ca/bundle.pem
    CA_PEM=$S/ca/next.pem CA_KEY=$S/ca/next.key bash mysql/server-cert.sh $S/certs "${HOSTS[@]}"
    cat $S/ca/bundle.pem >$S/certs/ca.pem # server-cert.sh wrote the new authority alone there
    reload
    # over TCP, checking chain and host name against the NEW authority only
    "${DC[@]}" exec -T "$SERVICE" sh -c 'cat >/tmp/next-ca.pem && MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --protocol=TCP -h "$1" --ssl-mode=VERIFY_IDENTITY --ssl-ca=/tmp/next-ca.pem -N -e "SELECT 1" >/dev/null' sh "${HOSTS[0]}" <$S/ca/next.pem
    "${DC[@]}" restart app; "${DC[@]}" up -d --wait app
    echo "rotate-ca: the server shows the new certificate. Next: rotate-ca.sh finish"
    ;;
  finish)
    [ -e $S/ca/next.key ] || die "run prepare and switch first"
    openssl verify -CAfile $S/ca/next.pem $S/certs/server.pem >/dev/null 2>&1 || die "the server certificate is not from the new authority: run switch"
    cat $S/ca/next.pem >$S/certs/ca.pem
    cat $S/ca/next.key >$S/ca/ca.key
    to_app
    reload
    rm -f $S/ca/next.key $S/ca/next.pem $S/ca/previous.pem $S/ca/bundle.pem
    echo "rotate-ca: only the new authority is trusted"
    ;;
  *) die "usage: rotate-ca.sh prepare|switch|finish" ;;
esac
