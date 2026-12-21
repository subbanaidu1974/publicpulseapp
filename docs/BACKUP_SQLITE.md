# Backup of the preview (SQLite) stack, the copy to a second computer, and rebuilding a server (S-273)

For the stack of `deploy/docker-compose.staging.yml` with its stores on SQLite. Stores on MySQL: `docs/RUNBOOK.md` section 13.

The scripts here are the documented, tested version. A server or computer that already runs its own cron line or pull script keeps running them until a person replaces them; nothing in the repository installs anything.

## 1. What a backup holds

| Part | Where it comes from | In a set when |
| --- | --- | --- |
| Four stores (identity, issues, survey, audit) | `backup.cjs` | always |
| Issue photos and voice notes, consultation recordings, submitted photos | `backup.cjs --with-files` | `BACKUP_WITH_FILES=1` |
| Media content store (database and objects) | `media-backup.cjs` | `BACKUP_MEDIA=1` |
| `CIVIC_BACKUP_KEY`, `CIVIC_DEV_MASTER_KEY`, the rest of `deploy/staging.env` | **never** | keep them yourself, see below |
| Audit anchor file (`/var/lib/pulse/anchors/`) | not copied | |

**Both keys must be kept somewhere else than the server.** Without `CIVIC_BACKUP_KEY` no set opens. Without `CIVIC_DEV_MASTER_KEY` the restored data opens but encrypted fields and photos cannot be read. Copy both from `deploy/staging.env` into a password manager.

A file erased on request stays in the older sets until rotation drops them (14 sets by default), the same as an erased row.

## 2. On the server: daily

Needs an image built from this version (`restore.cjs`, `media-backup.cjs`, and the photo and media folders inside the volume are new in it). Then, as a user who may run docker:

```bash
BACKUP_WITH_FILES=1 bash /opt/apps/people-pulse/deploy/backup/server-backup.sh
```

It runs the backup inside the app container and mirrors the container's backup folder to `deploy/backup/out/sets` on the host (mode 700). It refuses to record success for a set made with the public development key. The cron lines are in `deploy/backup/crontab.example`. Settings are listed at the head of the script.

Submitted photos and media objects that an older image wrote are in the container's own layer, not the volume, and are lost when that container is replaced. Before the first deploy of this version, look: `docker compose -f docker-compose.staging.yml exec app ls data/photo-submissions data/media-store`, and `docker compose cp` anything there into the matching folder under `/var/lib/pulse` of the new container.

## 3. On the second computer: pull

Node is all it needs. It uses the `ssh` and `scp` already on the computer, never asks for a password (use a key that can only read that folder), never decrypts and never deletes a set.

```bash
node pull-backup.mjs pull --from <user>@<server>:/opt/apps/people-pulse/deploy/backup/out/sets --to <folder> --key <private key file> --alert-file <a file you will see>
node pull-backup.mjs check --to <folder>
```

The server address and key path are arguments: do not write them into the repository. On Windows, one scheduled task a day running `pull`, with "run as soon as possible after a missed start" switched on, is enough. The sets here grow without limit: remove old ones by hand.

## 4. How a failure is noticed (no third party)

| What goes wrong | Where it shows |
| --- | --- |
| The backup on the server fails | `out/FAILED`, the log, and `BACKUP_ALERT_HOOK` if you set one |
| No good backup for 36 hours | `server-backup.sh check` (second cron line), and every pull fails with "stopped making backups" |
| The pull fails or a checksum differs | `FAILED` in the folder, the `--alert-file`, the `--alert-cmd` program if set |
| The pull never runs (computer off, task removed) | **only** when someone runs `check` or looks. Nothing on either machine can tell a person about that by itself |

## 5. Rebuild on a new machine

Not rehearsed on a real server.

1. Set up the server as in `docs/DEPLOY_IONOS.md`, with the **old** `CIVIC_BACKUP_KEY` and `CIVIC_DEV_MASTER_KEY` in `deploy/staging.env` before anything starts. Do not start the app.
2. Copy the pulled folder to the server, then in `deploy/`:
   ```bash
   docker compose -f docker-compose.staging.yml run -d --no-deps --name pp-restore app sleep 600
   docker cp <pulled folder>/. pp-restore:/tmp/pulled
   docker exec pp-restore node dist/scripts/restore-drill.cjs --dir /tmp/pulled
   docker exec pp-restore node dist/scripts/restore.cjs --dir /tmp/pulled
   ```
3. Only with a media set: `docker exec pp-restore node dist/scripts/media-backup.cjs restore --file /tmp/pulled/media/<manifest> --into /var/lib/pulse/media-restore`, then move `store/*` to `/var/lib/pulse/media-store` and `content.db` to `/var/lib/pulse/civic.content.db`.
4. `docker rm -f pp-restore`, start the app, check `/readyz`, sign in, open a report with a photo.
5. Erasures made after the set was taken have to be made again.

`restore.cjs` refuses where a store already exists, and writes nothing unless the whole drill passes.

The restore check reports a row whose photo or recording is not in the set. After `media:migrate finalize` has removed local copies (never run so far) such files live only in the media store, and the check will name them: use the media set for those.

## 6. Rehearsal

```bash
npm run build
PP_IMAGE=people-pulse:<a tag on this computer> bash deploy/backup/rebuild-rehearsal.sh
```

Runs sections 2, 3 and 5 on local containers with SYNTHETIC data and destroys the "old server" (container and volume) in between. It covers:

* the four stores, and the issue photos, submitted photos and consultation recordings that `--with-files` puts in the set: row counts and file checksums before and after;
* the media content store: three small synthetic objects under `private/` and `public/` of the media store go into the media set, which is drilled and then restored as section 5 step 3 says; their checksums are compared after the rebuild;
* a sign-in and a report with a photo: before the backup it signs in as the synthetic demo persona `resident_verified` (the app's own `/demo/login`, which exists only outside production and only on a local address), uploads a synthetic PNG and reports an issue with it (`deploy/backup/rehearsal-app.cjs`). After the rebuild it signs in again, opens that report and its photo through the app's routes, and the checksum of the bytes the app serves must equal the one from before.

It uses SYNTHETIC data and demo sign-in only, no real person, photo, key or provider. It proves that the scripts and the restore order work, not a real server, a real network or real volumes, a production-mode start, real sign-in (phone or e-mail codes), or a recovery time. It needs an app image already on this computer and does not pull anything.

Status of this version of the rehearsal: **run on 2026-12-21 on a developer computer, passed**, local containers, SYNTHETIC data. Rows and file checksums matched (photos, recordings, 3 media-store objects); a new session signed in as the synthetic persona `resident_verified` on the restored account and opened a report with its photo (268 bytes, same sha256 as before the rebuild); the new container was ready 5 s after the restore, whole run 16 s. This proves the scripts, not a real server. The earlier version (rows, files, an empty media store, no sign-in) was run on 2026-12-16.

**Gap found and closed (2026-12-21):** the nightly `backup.cjs` line on the server did not pass `--with-files`, so the nightly sets held the four stores but no photos or recordings (the real rebuild drill restored 0 files). The owner approved the change and it was made on the server the same day: the 01:00 line now passes `--with-files` (a manual run worked and reported 0 files, because no photo or recording has been uploaded yet). The first nightly set that holds real uploads is the real test; restore one to confirm.

## Copy to a bucket (S-273, 2026-12-17)

`deploy/backup/copy-sets-to-bucket.sh` sends the newest encrypted set (the four `civic-<stamp>.*.db.enc` files, then the manifest) from the app container to an S3-compatible bucket, here Google Cloud Storage in Mumbai (`people-pulse-media-518003`, folder `backups/sqlite/<stamp>/`). Plain `pre-migrate-*.db` files are never sent. A set already sent is not sent again.

* The key is a Google "HMAC key" of the service account `backup-copy`, which holds only Storage Object Creator and Storage Object Viewer on that bucket: a taken-over server cannot delete or overwrite the copies. It is written by `backup/set-bucket-key.sh` (typed hidden, file mode 600, `backup/bucket.env`).
* `bash backup/copy-sets-to-bucket.sh check` fails when the last copy failed or is older than 36 hours; `BACKUP_ALERT_HOOK` is told on failure.
* **Rebuild drill on the real server (2026-12-21).** Newest bucket set (`civic-20261220T010001Z`, 5 files, 73 MB) downloaded to a scratch folder (about 21 s) and restored into an empty throwaway container with no volume: `restore-drill` OK (4 stores, 114 tables, audit chain over 123,379 entries), `restore.cjs` OK, then the app started on the restored data and `/readyz` was OK 2 s later (about 32 s from bucket to ready). The app ran in development mode with dummy providers, because production mode refuses to start without real providers and the live settings were not given to a second copy. Not covered: a different machine, the media set, production-mode start, sign-in, a report with a photo.
* **Recovery targets for the pilot (2026-12-19 and 2026-12-21, set by the owner).** Data loss: at most 24 hours (nightly backup 01:00 UTC, bucket copy 01:30 UTC). Bucket retention: **24 hours, confirmed by the owner on 2026-12-21** (the 30 days that had been proposed were declined). The effect: a problem noticed more than a day after it happened cannot be undone from the bucket, because older sets are deleted. Recovery time: **at most 4 hours** from the start of an outage to residents signing in again (set 2026-12-21). Evidence so far: the real-server drill of 2026-12-21 went from the bucket copy to a ready app in about 32 s, but on the same server; a rebuild on a different machine, including getting that machine, has not been tried, so the 4 hours is a target, not yet proven.
* **Failure alert by e-mail (2026-12-18, live).** `deploy/backup/alert-by-mail.sh` is the `BACKUP_ALERT_HOOK`: it sends one plain message through Brevo (key, sender from `staging.env`; recipient from `deploy/backup/alert.env`, mode 600, one line `ALERT_TO_EMAIL=...`). The server cron sets `BACKUP_ALERT_HOOK` and has a third line at 01:45 UTC that runs `copy-sets-to-bucket.sh check`, so a failed copy, or a copy older than 36 hours (which is what a missing nightly backup looks like), e-mails the owner. A test message arrived in the inbox on 2026-12-18. It sends nothing when all is well. Limits: it relies on Brevo and the server being up; a dead server sends nothing, and the nightly `backup.cjs` line itself is not wrapped (its failure shows as the stale copy after up to 36 hours).
* **Kept for 24 hours only, for now (owner's choice, 2026-12-17).** A bucket lifecycle rule deletes anything under `backups/sqlite/` once it is 1 day old (Google runs it about once a day, so up to two sets can be there). Because the bucket has versioning and soft delete, a deleted copy can still be recovered by the owner for up to 7 days; nothing on the server can do that. The risk: if the copy fails for a day, the bucket ends up with nothing. Watch `copy-sets-to-bucket.sh check`, and lengthen the rule (Cloud Storage, Lifecycle) before real resident data arrives.
* The files stay unreadable without `CIVIC_BACKUP_KEY`, which is in the owner's password vault and not on the bucket path.
* **Restore drill from the bucket (2026-12-17, real server).** Downloaded the newest set from the bucket to a scratch folder with the read-only key (5 files, 57 MB, 22 s), ran `restore-drill.cjs` on it in a throwaway container of the app image (no volume, no live data touched): OK, 4 stores, 114 tables, row counts equal to the manifest, audit chain verified over 90,158 entries, 3 s. About 25 s from bucket to verified. Scratch folder removed. This proves the bucket copy opens with the owner's key and is complete; it is NOT a rebuild on a new machine and covers no media set.
