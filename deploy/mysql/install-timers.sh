#!/usr/bin/env bash
# Installs the systemd timers of the MySQL backup, the binary-log shipping and the daily check (S-273). It changes nothing unless you give --yes.
#   bash mysql/install-timers.sh --dry-run        print every step it would take, change nothing (also what no argument does)
#   sudo bash mysql/install-timers.sh --yes       copy the units, reload systemd, enable and start the three timers
#   bash mysql/install-timers.sh --remove --yes   stop and disable the timers and remove the units
# Options: --unit-dir <dir>   where units go (default /etc/systemd/system)      --app-dir <dir>   the app folder the units name (default /opt/apps/people-pulse)
#          --no-systemctl     copy or remove the files only (a rehearsal into a throw-away folder)
# The units name the app folder /opt/apps/people-pulse; with another --app-dir the copies are edited to match. Nothing is started that you did not
# list above, no setting is written, and the settings file /etc/people-pulse-backup.env is yours to make (docs/backend/MYSQL_ON_VPS.md).
# This is not run by any deploy. Installing the timers does not make a backup exist anywhere else: BACKUP_COPY_HOOK does that.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
UNITS_SRC="$HERE/systemd"
UNIT_DIR=/etc/systemd/system
APP_DIR=/opt/apps/people-pulse
MODE=dry
SYSTEMCTL=1
REMOVE=0
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) MODE=dry ;;
    --yes) MODE=do ;;
    --remove) REMOVE=1 ;;
    --no-systemctl) SYSTEMCTL=0 ;;
    --unit-dir) UNIT_DIR=${2:?--unit-dir needs a folder}; shift ;;
    --app-dir) APP_DIR=${2:?--app-dir needs a folder}; shift ;;
    -h | --help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "install-timers: unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
FILES=(pp-mysql-backup.service pp-mysql-backup.timer pp-mysql-backup-failed.service pp-mysql-backup-check.service pp-mysql-backup-check.timer pp-mysql-binlog.service pp-mysql-binlog.timer)
TIMERS=(pp-mysql-backup.timer pp-mysql-backup-check.timer pp-mysql-binlog.timer)
for f in "${FILES[@]}"; do [ -f "$UNITS_SRC/$f" ] || { echo "install-timers: $UNITS_SRC/$f is missing" >&2; exit 1; }; done

if [ "$MODE" = dry ]; then say() { echo "[dry run, nothing changed] $*"; }; else say() { echo "install-timers: $*"; }; fi
act() { # act <description> <command...>: print it, and run it only for --yes
  say "$1"; shift
  [ "$MODE" = do ] || return 0
  "$@"
}
render() { sed "s#/opt/apps/people-pulse#$APP_DIR#g" "$UNITS_SRC/$1" >"$UNIT_DIR/$1"; }

if [ "$MODE" = do ] && [ "$REMOVE" = 0 ] && [ ! -d "$APP_DIR/deploy/mysql" ]; then echo "install-timers: $APP_DIR/deploy/mysql does not exist: copy deploy/mysql there first (the units run the scripts from it)" >&2; exit 1; fi
if [ "$REMOVE" = 1 ]; then
  [ "$SYSTEMCTL" = 0 ] || act "systemctl disable --now ${TIMERS[*]}" systemctl disable --now "${TIMERS[@]}"
  for f in "${FILES[@]}"; do act "remove $UNIT_DIR/$f" rm -f "$UNIT_DIR/$f"; done
  [ "$SYSTEMCTL" = 0 ] || act "systemctl daemon-reload" systemctl daemon-reload
else
  act "make the folder $UNIT_DIR" mkdir -p "$UNIT_DIR"
  for f in "${FILES[@]}"; do act "copy $f to $UNIT_DIR/$f (app folder $APP_DIR)" render "$f"; done
  if [ "$SYSTEMCTL" = 1 ]; then
    act "systemctl daemon-reload" systemctl daemon-reload
    act "systemctl enable --now ${TIMERS[*]}" systemctl enable --now "${TIMERS[@]}"
    say "then look at: systemctl list-timers 'pp-mysql-*'"
  fi
  say "settings file: $( [ -f /etc/people-pulse-backup.env ] && echo 'present' || echo '/etc/people-pulse-backup.env does not exist yet (mode 600; BACKUP_COPY_HOOK, BACKUP_ALERT_HOOK ...)' )"
  say "no BACKUP_COPY_HOOK means no copy leaves this server: set one, and rehearse it, before relying on these timers"
fi
[ "$MODE" = do ] || say "run again with --yes to do this"
