#!/usr/bin/env bash
# Rotates the password of one MySQL user of the set-up of mysql/setup.sh (S-272), with the old one still valid in between.
#   bash mysql/rotate-password.sh begin  <who>   new password (old one retained), written to mysql/secrets/ and staging.env, app restarted
#   bash mysql/rotate-password.sh finish <who>   the old password stops working. Run it once the app and the jobs are seen to work.
#   bash mysql/rotate-password.sh leaked <who>   a password that leaked: the old one stops at once and that user's sessions are ended
# <who>: identity, issues, survey, audit, audit_redact, audit_verify or migrate. The root password is not handled (docs/RUNBOOK.md).
# The app is one container, so restarting it is a short interruption. APP_IMAGE must name the running release (or ../release.env does).
# Run from anywhere. Prints no password. DC: the compose command (as in mysql/dump.sh).
# A password that mysql/switch.sh put into a file of the app's volume (SECRET_FILES=1) is rotated in that file. A password read from any other
# mounted file is not touched: rotate it by hand.
set -euo pipefail
cd "$(dirname "$0")/.."
read -r -a DC <<<"${DC:-docker compose -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml}"
SERVICE="${DB_SERVICE:-mysql}"
die() { echo "rotate: $*" >&2; exit 1; }
[ $# -eq 2 ] || die "usage: rotate-password.sh begin|finish|leaked <identity|issues|survey|audit|audit_redact|audit_verify|migrate>"
step=$1 who=$2
case $step in begin | finish | leaked) ;; *) die "the step is begin, finish or leaked" ;; esac
# user, the settings that hold its password, and whether the app reads it
case $who in
  identity | issues | survey) user=pp_${who}_app vars="PP_DB_${who^^}_PASSWORD" app=1 ;;
  audit) user=pp_audit_app vars=PP_DB_AUDIT_PASSWORD app=1 ;;
  audit_redact) user=pp_audit_redact vars=PP_DB_AUDIT_REDACT_PASSWORD app=1 ;;
  audit_verify) user=pp_audit_verify vars=PP_DB_AUDIT_VERIFY_PASSWORD app=0 ;;
  migrate) user=pp_migrate vars="PP_MIGRATE_IDENTITY_PASSWORD PP_MIGRATE_ISSUES_PASSWORD PP_MIGRATE_SURVEY_PASSWORD PP_MIGRATE_AUDIT_PASSWORD" app=0 ;;
  *) die "unknown user $who" ;;
esac
if [ "$who" = migrate ]; then files=(mysql/secrets/jobs.env); else files=(mysql/secrets/users.env mysql/secrets/app.env staging.env); fi
[ -d mysql/secrets ] || die "mysql/secrets is missing"
marker="mysql/secrets/rotating.$who"
# 1 when this password is in the file of the app's volume that "SECRET_FILES=1 switch.sh" made
from_file=0
if [ "$app" = 1 ] && [ -f staging.env ] && tr -d '\r' <staging.env | grep -qxF "${vars}_FILE=/var/lib/pulse/db-secrets/$vars"; then from_file=1; fi
[ "$app" = 0 ] || { [ "$step" = finish ] && [ "$from_file" = 0 ]; } || {
  if [ -z "${APP_IMAGE:-}" ] && [ -f ../release.env ]; then APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); fi
  [ -n "${APP_IMAGE:-}" ] || die "APP_IMAGE is not set and ../release.env names no release: without it an older image could start"
  export APP_IMAGE
}
# Before any password changes: every place the new one has to be written must be there, or the app or a job is locked out.
preflight() {
  local f v store writes=("${files[@]}")
  [ "$who" != migrate ] || writes+=(mysql/secrets/cutover.env mysql/secrets/init/init.sql)
  for f in "${writes[@]}"; do
    [ -f "$f" ] && [ -w "$f" ] && [ -w "$(dirname "$f")" ] || die "$f is missing or cannot be written: nothing changed"
  done
  has() { grep -q "^$2=" "$1" || die "$1 has no $2= line: nothing changed"; }
  for v in $vars; do
    for f in staging.env "${files[@]}"; do
      { [ "$from_file" = 1 ] && [ "$f" = staging.env ]; } || [ ! -f "$f" ] || ! grep -q "^${v}_FILE=." "$f" || die "${v}_FILE is set in $f: that password comes from a mounted file, rotate it by hand (docs/RUNBOOK.md section 11). Nothing changed"
    done
  done
  if [ "$who" = migrate ]; then
    for v in $vars; do has mysql/secrets/jobs.env "$v"; done
    for store in IDENTITY ISSUES SURVEY AUDIT; do has mysql/secrets/cutover.env "PP_DB_${store}_PASSWORD"; done
    grep -q "^CREATE USER 'pp_migrate'@'%' IDENTIFIED BY '" mysql/secrets/init/init.sql || die "mysql/secrets/init/init.sql does not create pp_migrate: nothing changed"
    return
  fi
  has mysql/secrets/users.env "$vars"
  [ "$app" = 1 ] || return 0
  has mysql/secrets/app.env "$vars"
  if [ "$from_file" = 1 ]; then
    ! grep -q "^$vars=" staging.env || die "staging.env has both $vars and ${vars}_FILE: nothing changed"
    [ "$step" = finish ] || "${DC[@]}" run --rm -T --no-deps --user root --entrypoint sh app -c 'test -s "/var/lib/pulse/db-secrets/$1" && test -w /var/lib/pulse/db-secrets' sh "$vars" </dev/null ||
      die "the password file of $vars in the app's volume is missing or cannot be written: nothing changed"
    return 0
  fi
  store=${who%_redact}
  ! grep -qiE "^PP_${store^^}_STORE=[\"' ]*data" staging.env || has staging.env "$vars"
}
# the statement holds the password: it goes to the client on standard input, never on a command line
sql() { "${DC[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -uroot' >/dev/null; }

if [ "$step" = finish ]; then
  [ -e "$marker" ] || die "no rotation of $who is open"
  # begin changes MySQL and the files of this server first: if writing the volume file then failed, the app still signs in with the old one
  if [ "$from_file" = 1 ]; then
    sed -n "s/^$vars=//p" mysql/secrets/users.env | tr -d '\r\n' |
      "${DC[@]}" run --rm -T --no-deps --user root --entrypoint sh app -c '[ "$(cat)" = "$(cat "/var/lib/pulse/db-secrets/$1")" ]' sh "$vars" ||
      die "the file of $vars in the app's volume does not hold the password of mysql/secrets/users.env: the old password was NOT discarded. Recover with \"rotate-password.sh leaked $who\", or run \"SECRET_FILES=1 bash mysql/switch.sh\" again (APP_IMAGE set) and then finish"
  fi
  echo "ALTER USER '$user'@'%' DISCARD OLD PASSWORD;" | sql
  rm -f "$marker"
  echo "rotate: the old password of $user no longer works"
  exit 0
fi

# a second RETAIN would drop the first password while something may still use it
[ "$step" != begin ] || [ ! -e "$marker" ] || die "a rotation of $who is already open: finish it first"
preflight
new=$(openssl rand -hex 24)
if [ "$step" = begin ]; then retain=" RETAIN CURRENT PASSWORD"; else retain=""; fi
echo "ALTER USER '$user'@'%' IDENTIFIED BY '$new'$retain;" | sql
[ "$step" != begin ] || : >"$marker"
for f in "${files[@]}"; do
  for v in $vars; do sed -i "s/^$v=.*/$v=$new/" "$f"; done
done
if [ "$from_file" = 1 ]; then
  printf '%s' "$new" | "${DC[@]}" run --rm -T --no-deps --user root --entrypoint sh app -c \
    'umask 077; f="/var/lib/pulse/db-secrets/$1"; cat >"$f.new" && chown node:node "$f.new" && chmod 400 "$f.new" && mv -f "$f.new" "$f"' sh "$vars"
fi
if [ "$who" = migrate ]; then
  for s in IDENTITY ISSUES SURVEY AUDIT; do sed -i "s/^PP_DB_${s}_PASSWORD=.*/PP_DB_${s}_PASSWORD=$new/" mysql/secrets/cutover.env; done
  # a server rebuilt from nothing creates this user from init.sql, so it must say the new password. Written into the file: its owner stays
  if [ -f mysql/secrets/init/init.sql ]; then
    first_start=$(sed "s/^\(CREATE USER 'pp_migrate'@'%' IDENTIFIED BY '\)[^']*'/\1$new'/" mysql/secrets/init/init.sql)
    printf '%s\n' "$first_start" >mysql/secrets/init/init.sql
  fi
fi
if [ "$step" = leaked ]; then
  echo "ALTER USER '$user'@'%' DISCARD OLD PASSWORD;" | sql
  rm -f "$marker"
  # KILL USER does not exist: one KILL per session, written by the server itself
  ids=$(echo "SELECT id FROM information_schema.processlist WHERE user = '$user';" | "${DC[@]}" exec -T "$SERVICE" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -uroot' | tr -d '\r')
  for id in $ids; do echo "KILL $id;" | sql || true; done
  echo "rotate: ended $(echo "$ids" | grep -c .) session(s) of $user"
fi
# a changed file alone does not make compose recreate the container, and the app reads it when it starts
[ "$from_file" = 0 ] || "${DC[@]}" restart app
[ "$app" = 0 ] || "${DC[@]}" up -d --wait app
if [ "$step" = begin ]; then echo "rotate: $user has a new password, the old one still works. Check the app, then: rotate-password.sh finish $who"
else echo "rotate: $user has a new password, the old one is gone"; fi
