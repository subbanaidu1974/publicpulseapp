#!/usr/bin/env bash
# Server side of the release pipeline (scripts/release-image.mjs): pull the app's image from the registry and, only
# when it changed, run app-deploy.sh "up" for that app. Meant for a systemd timer (deploy/vps/systemd), so a new
# release reaches the server without anyone logging in over SSH.
#
#   bash pull-and-deploy.sh apps/people-pulse.conf
#
# It does nothing when the registry is unreachable, the server is not logged in to it, or the image is unchanged.
# One app at a time (a lock), and a failed deploy is left as it is for a person to read in the log.
set -euo pipefail

conf=${1:?usage: pull-and-deploy.sh apps/<app>.conf}
here=$(cd "$(dirname "$0")" && pwd)
[ -r "$conf" ] || conf="$here/$conf"
[ -r "$conf" ] || { echo "cannot read $conf" >&2; exit 2; }
image=$(sed -n 's/^IMAGE=//p' "$conf" | head -1 | tr -d '"\r')
[ -n "$image" ] || { echo "$conf has no IMAGE" >&2; exit 2; }
build=$(sed -n 's/^BUILD=//p' "$conf" | head -1 | tr -d '"\r')
[ "$build" = 0 ] || { echo "$conf builds on the server (BUILD is not 0): nothing to pull" >&2; exit 2; }

exec 9>"/var/lock/pull-and-deploy-$(basename "$conf" .conf).lock"
flock -n 9 || { echo "another run is in progress"; exit 0; }

before=$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)
if ! docker pull -q "$image" >/dev/null 2>&1; then
  echo "$(date -Is) cannot pull $image (not logged in to the registry, or no network): nothing changed"
  exit 0
fi
after=$(docker image inspect -f '{{.Id}}' "$image")
if [ "$before" = "$after" ]; then
  echo "$(date -Is) $image is unchanged"
  exit 0
fi
echo "$(date -Is) new $image ($after): deploying"
bash "$here/app-deploy.sh" "$conf" up
