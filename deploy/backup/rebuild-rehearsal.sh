#!/usr/bin/env bash
# Fresh-machine rebuild rehearsal on this computer (S-273, docs/BACKUP_SQLITE.md). SYNTHETIC data only; it proves the scripts, not an off-server
# copy, a real server or a recovery time. From the repository root, after `npm run build:server` or `npm run build`:
#   PP_IMAGE=people-pulse:<tag already on this machine> bash deploy/backup/rebuild-rehearsal.sh [work folder]
# "Old server": the app in a container with its own volume -> server-backup.sh -> pull-backup.mjs to the work folder. Then the container AND the
# volume are destroyed, and a new one with an empty volume gets the pulled set, restore.cjs, the media set, and a start. Besides the rows and files it
# seeds three media-store objects and (through the app's own demo sign-in, rehearsal-app.cjs) one synthetic report with a photo, and after the rebuild it
# compares every checksum and signs in again to open that report and its photo. Nothing is downloaded or published.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash must not rewrite the paths inside the containers
root=$(cd "$(dirname "$0")/../.." && pwd)
command -v cygpath >/dev/null && root=$(cygpath -m "$root")
work=${1:-$(mktemp -d)}; mkdir -p "$work"
command -v cygpath >/dev/null && work=$(cygpath -m "$work")
[ -f "$root/dist/scripts/restore.cjs" ] || { echo "dist/scripts/restore.cjs is missing: npm run build first" >&2; exit 1; }
export PP_IMAGE=${PP_IMAGE:?set PP_IMAGE to an image of this app already on this machine}
export R_PROJECT=pp-rebuild-$$ R_DIST="$root/dist"
# keys made for this run only, standing for the two a real owner keeps apart from the backups
export R_MASTER_KEY R_BACKUP_KEY
R_MASTER_KEY=$(openssl rand -hex 32); R_BACKUP_KEY=$(openssl rand -hex 32)
dc=(docker compose -f "$root/deploy/backup/rehearsal-compose.yml")
cleanup() { "${dc[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
say() { echo "[SYNTHETIC rehearsal] $*"; }
data() { "${dc[@]}" exec -T app node - "$1" <"$root/deploy/backup/rehearsal-data.cjs"; }
appcheck() { "${dc[@]}" exec -T app node - "$@" <"$root/deploy/backup/rehearsal-app.cjs"; }
ready() {
  for _ in $(seq 60); do
    "${dc[@]}" exec -T app node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" && return 0
    sleep 2
  done
  "${dc[@]}" logs --tail 30 app >&2; return 1
}
start_time=$(date +%s)

say "old server: start and seed"
"${dc[@]}" up -d --pull never --no-build app
ready
data seed
appcheck seed >"$work/seeded-ids.txt"
issue=$(sed -n 's/^issue=//p' "$work/seeded-ids.txt"); media=$(sed -n 's/^media=//p' "$work/seeded-ids.txt")
[ -n "$issue" ] && [ -n "$media" ] || { echo "the synthetic report was not created" >&2; exit 1; }
data fingerprint >"$work/before.txt"
appcheck open "$issue" "$media" >>"$work/before.txt"

say "old server: daily backup, then the pull to the other computer"
DC="${dc[*]}" BACKUP_HOST_DIR="$work/server-host" BACKUP_WITH_FILES=1 BACKUP_MEDIA=1 bash "$root/deploy/backup/server-backup.sh"
node "$root/deploy/backup/pull-backup.mjs" pull --from "$work/server-host/sets" --to "$work/owner-computer"

say "the old server is destroyed (container and volume)"
"${dc[@]}" down -v >/dev/null
rm -rf "$work/server-host"

say "new machine: empty volume, the pulled set, restore"
rebuild=$(date +%s)
"${dc[@]}" run -d --no-deps --pull never --name "$R_PROJECT-restore" app sleep 600 >/dev/null
docker cp "$work/owner-computer/." "$R_PROJECT-restore:/tmp/pulled"
docker exec "$R_PROJECT-restore" node dist/scripts/restore-drill.cjs --dir /tmp/pulled
docker exec "$R_PROJECT-restore" node dist/scripts/restore.cjs --dir /tmp/pulled
# the media content store (three synthetic objects): the set must pass its own drill, then it is restored as docs/BACKUP_SQLITE.md section 5 step 3 says
docker exec "$R_PROJECT-restore" sh -c 'm=$(ls /tmp/pulled/media/media-*.manifest.json | tail -n 1); node dist/scripts/media-backup.cjs drill --file "$m" && node dist/scripts/media-backup.cjs restore --file "$m" --into /var/lib/pulse/media-restore && mkdir -p /var/lib/pulse/media-store && cp -R /var/lib/pulse/media-restore/store/. /var/lib/pulse/media-store/ && { [ ! -f /var/lib/pulse/media-restore/content.db ] || cp /var/lib/pulse/media-restore/content.db /var/lib/pulse/civic.content.db; } && rm -rf /var/lib/pulse/media-restore'
docker rm -f "$R_PROJECT-restore" >/dev/null
"${dc[@]}" up -d --pull never --no-build app
ready
rebuilt=$(($(date +%s) - rebuild))
data fingerprint >"$work/after.txt"
appcheck open "$issue" "$media" >>"$work/after.txt"
diff "$work/before.txt" "$work/after.txt"
cat "$work/after.txt"
say "OK: rows, file checksums (photos, recordings, media-store objects) and the signed-in report with its photo match; new machine ready in ${rebuilt} s; whole run $(($(date +%s) - start_time)) s"
