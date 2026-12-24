# MySQL on the staging server

MySQL 8.4 in a container beside the staging app, for testing. It is not the launch database: that one moves to India before any real resident's data is collected ([DECISIONS.md](DECISIONS.md)).

## What moves

| Store | Switch | Database |
| --- | --- | --- |
| Audit log | `PP_AUDIT_STORE=data` ([AUDIT_STORE.md](AUDIT_STORE.md)) | `pp_audit` |
| Identity | `PP_IDENTITY_STORE=data` | `pp_identity` |
| Issues | `PP_ISSUES_STORE=data` | `pp_issues` |
| Survey | `PP_SURVEY_STORE=data` | `pp_survey` |

Each switch is off by default. The content, history, shared and idempotency stores stay on SQLite.

The app refuses to start with a store switch when the database cannot be reached, a MySQL migration of this release has not been applied (or an applied one was edited), its tables or columns differ from this release, the store is switched for the first time and the database is not an exact copy of the SQLite file, or a store that was switched before is no longer asked for (`server/civic/core/storeSwitch.ts`).

Rehearse on a development machine first: `bash scripts/mysql-on-vps-rehearsal.sh` (needs Docker, openssl, curl, a free port 3200). It builds the image, signs up an account on SQLite, runs every step below, redeploys, checks that dropping the setting is refused, and restores a dump into a second server.

## Releases after the switch

SQLite migrations run on every start that is not refused, but they do **not** reach a switched store. A release that changes a store carries the same change as a numbered MySQL migration (`server/data/schema/upgrades.ts`; `tests/backend/schemaUpgrades.test.ts` fails without it, see [MIGRATIONS.md](MIGRATIONS.md)). The `db-migrate` job applies them. The app does not: it refuses to start on a database that is behind ("is behind this release").

`npm run deploy` runs the job when it is needed, for an app whose settings file has `DB_COMPOSE_FILE` (People Pulse does) and once a `PP_..._STORE=data` line is in `staging.env`: it asks the new image whether a database is behind, and only then dumps (`mysql/dump.sh`), runs `db-migrate` and `db-users`, and replaces the app. It stops with the running release untouched when the dump or a job fails ([DEPLOYMENT.md](../DEPLOYMENT.md) section 8). **Tested with stubs only; never run on a server.** For the first such release also run `bash mysql/app-volume.sh save` first, and copy the dump and that file off the server.

By hand, when the deploy did not do it (the new app refuses to start with "is behind this release", and the deploy puts the previous release back):

1. Back up (`bash mysql/dump.sh`), then on the server, in the `deploy` folder: `APP_IMAGE=people-pulse:<commit> $DC run --rm db-migrate`, then `APP_IMAGE=people-pulse:<commit> $DC run --rm db-users` (new tables of the audit log need grants).
2. Deploy again.

The previous release starts on a database a newer release upgraded only when the added columns are nullable or have a default, and only if it was built on 2026-12-13 or later: an older one compares columns exactly, keeps running until it is restarted and then does not start. With such a release, do step 2 at once and fix forward if the new release fails. A release that added a table is covered the same way; a changed or removed column never is.

## Before the server

1. The server builds from the `dev` branch. This code, including the image scripts (`cutover.cjs`, `mysql-users.cjs`), must be on `dev` and deployed.
2. Copy `deploy/docker-compose.mysql.staging.yml` and `deploy/mysql/` to the server's `deploy` folder. `npm run deploy` sends only the staging compose file, so copy these by hand.
3. Take a backup first (`docs/RUNBOOK.md`).

The server has 3.8 GB of memory. MySQL is capped at 768 MB (buffer pool 256 MB, performance schema off). No port is published.

## Steps, on the server, in the `deploy` folder

Without `APP_IMAGE` the compose files take `people-pulse:staging`, which may be an older build than the release that is running. Set it in the shell first, here and in "Going back".

```sh
export APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); echo "${APP_IMAGE:?no current release recorded}"
DC="docker compose -p people-pulse -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml"
bash mysql/setup.sh                      # certificate and passwords, once, in mysql/secrets/
$DC up -d --wait mysql
$DC run --rm db-migrate
$DC run --rm db-users                    # after the migrations: the audit grants are on tables
$DC stop app                             # the sources must not change while they are copied
$DC run --rm cutover window on
$DC run --rm cutover prepare
$DC run --rm cutover plan                # must be clean
$DC run --rm cutover run --yes
$DC run --rm cutover verify
$DC run --rm cutover window off
DC="$DC" bash mysql/switch.sh            # writes staging.env, starts the app
```

Optional: `SECRET_FILES=1 DC="$DC" bash mysql/switch.sh` keeps the database passwords out of the app's environment (`docs/backend/DB_SECURITY.md`).

The settings are in `staging.env`; the certificate authority and the records of the switch are in the app's volume, so an ordinary deploy keeps them. The MySQL container keeps running across deploys.

If the copy fails part way, the app is untouched: switch the window off, start the app, fix the cause, then empty the targets with `cutover wipe` ([CUTOVER.md](CUTOVER.md)). If `switch.sh` fails because the app refuses to start, restore `staging.env.before-mysql` and start the app: nothing has been switched (no record is written until every store has passed its checks).

After the switch `cutover run` and `cutover wipe` refuse, because the databases hold the live data.

## Going back

The app never switches back by itself: once it has started on MySQL it refuses to start without it, because the SQLite files are frozen from then on. `cutover back` makes the way back without losing what was written since: it builds new SQLite files from the MySQL rows.

```sh
export APP_IMAGE=$(sed -n 's/^CURRENT_IMAGE=//p' ../release.env); echo "${APP_IMAGE:?no current release recorded}"
DC="docker compose -p people-pulse -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml"
$DC stop app                             # nothing may write while the files are built, the background jobs included
$DC run --rm cutover window on
$DC run --rm cutover back --stores identity,issues,survey,audit --yes
# remove the PP_..._STORE=data lines of those stores from staging.env (keep the rest)
$DC run --rm cutover window off
docker compose -p people-pulse -f docker-compose.staging.yml up -d --wait app
```

What it does, for each store named:

* It takes the schema of the frozen file, brings it to this release, empties it and fills it from MySQL, then compares row counts and a digest of every table. MySQL is only read. What was deleted since the switch (an erased account above all) stays deleted.
* For the audit log it first verifies the whole chain in MySQL with the application's key, and that the last entry of the SQLite log is in it. Entries keep their sequence numbers and hashes, so the chain and its outside anchors carry on. **Deciding to move the audit log back gives up the protection of its database users** (the application could then rewrite it): that is the owner's decision. Leave `audit` out of `--stores` to keep the log on MySQL.
* The frozen file is kept beside the new one as `<name>.before-rollback-<time>`. It holds the data as it was at the switch, personal data of since-erased accounts included: delete it once the rollback is accepted, within the retention rules.
* The record of the switch is removed last (a copy is kept), so a run that stops part way leaves the app insisting on MySQL, and can be repeated.

It refuses, and replaces nothing, when: the store was never switched; the read-only window is off; the MySQL database is behind this release or has migrations it does not know (use the release that applied them); a column or table differs; a MySQL table with rows has no SQLite table; the audit chain does not verify or has forked from the SQLite log; a foreign key of SQLite would be broken; or the built file differs from MySQL. If it refuses, stay on MySQL, or restore the dumps below into MySQL; do not edit the SQLite files by hand.

A row written straight into a frozen identity, issues or survey file after the switch (nothing in the app does this) is not in the new file; it is still in the `.before-rollback` file.

To switch again later, the MySQL databases must be emptied first (`cutover wipe`, which needs every store to be off; a single store has to be emptied by hand).

If the frozen file or the MySQL database is lost, there is no rollback: restore the SQLite files from the backup taken before the switch and lose everything written since. `staging.env.before-mysql` is the settings file as it was.

## Backups

`npm run backup` inside the app image has no MySQL tools and does not dump the switched stores, so after the switch it exits 3. Use `bash mysql/dump.sh` for one dump of the MySQL databases by hand, the timer below for the daily one, and keep the app's own backup for the files still on SQLite.

To restore, `bash mysql/restore.sh <file>` loads a dump into an empty server initialised by `mysql/setup.sh` (it creates `pp_migrate`, which the triggers are defined by); then run `$DC run --rm db-users`, because a dump holds no users or grants. The whole recovery, including the app volume (`mysql/app-volume.sh`), is in `docs/RUNBOOK.md` section 13.

The dump and `mysql/secrets/backup.key` are on the same server. Copy both elsewhere, or losing the server loses the data and its backups. Off-server copies are not set up.

### Scheduled backups

`mysql/backup-run.sh` runs `dump.sh`, reads the file back (decrypt, decompress, check that the dump reached its end), keeps the newest 14 and records the result. A systemd timer runs it daily at 20:30 UTC (02:00 in India). It is not installed by any deploy. After the switch, copy `deploy/mysql/` to the server again if it predates these files, then on the server as root (the units assume the app folder `/opt/apps/people-pulse`):

**On the preview server (teluguvoter.com) since 2026-12-23, by the owner's choice:** the backup runs weekly, Sunday 23:00 US Eastern, so losing the server can lose up to 7 days of data (this replaces the earlier 24-hour target for this server). Set in `/etc/systemd/system/pp-mysql-backup.timer.d/weekly.conf`; `service.d/max-age.conf` deletes server copies older than 92 days; `/etc/people-pulse-backup.env` has `BACKUP_KEEP=30` and `BACKUP_MAX_AGE_HOURS=192`. In the bucket, `backups/mysql/` is deleted after 76 days, plus up to 14 days of version and soft-delete retention. `install-timers.sh` does not create these overrides.

```sh
cd /opt/apps/people-pulse/deploy
cp mysql/systemd/pp-mysql-backup.service mysql/systemd/pp-mysql-backup.timer mysql/systemd/pp-mysql-backup-failed.service /etc/systemd/system/
systemctl daemon-reload
systemctl start pp-mysql-backup.service                 # one backup now; a failure shows here
journalctl -u pp-mysql-backup.service -n 20 --no-pager
bash mysql/backup-run.sh check                          # exit 0
systemctl enable --now pp-mysql-backup.timer
systemctl list-timers pp-mysql-backup.timer
```

Optional settings go in `/etc/people-pulse-backup.env` (mode 600), one `NAME=value` per line: `BACKUP_KEEP`, `BACKUP_DIR`, `BACKUP_MAX_AGE_HOURS`, `BACKUP_COPY_HOOK`, `BACKUP_ALERT_HOOK` and what your hooks need. Run `check` with the same `BACKUP_DIR` if you set one. A second timer runs `check` daily at 03:30 UTC:

```sh
cp mysql/systemd/pp-mysql-backup-check.service mysql/systemd/pp-mysql-backup-check.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now pp-mysql-backup-check.timer
```

**How a failure shows.** The unit is left failed (`systemctl --failed`), the system log gets an error tagged `pp-mysql-backup` (`journalctl -p err -t pp-mysql-backup`), and a `FAILED` file with the reason stays in the dump folder until a run succeeds. Older dumps are not removed by a failed run. A timer that never runs fails nothing: `bash mysql/backup-run.sh check` catches that (no good backup for 36 hours). **Telling a person (hook, not set up).** Set `BACKUP_ALERT_HOOK` to an executable you write (mail, SMS, a chat webhook). It gets one line as `$1` when a backup or a `check` fails; if it fails itself, the log says nobody was told. Without it **nobody is notified**. A server that is down runs no hook: that needs a check from outside.

**Off-server copy (hook, not set up).** Set `BACKUP_COPY_HOOK` to an executable you write. It gets the path of the new dump as `$1`, and a non-zero exit fails the backup (the local file is kept). The destination is the owner's choice (cost, and data residency: India). Keep the copy of `backup.key` apart from the copies of the dumps. The hook copies one file, so remote retention belongs to the destination.

`mysql/copy-hook-s3.sh` is an example for S3-compatible storage (`curl --aws-sigv4`, curl 8 or later): `S3_COPY_ENDPOINT`, `S3_COPY_BUCKET`, `S3_COPY_PREFIX`, `S3_COPY_REGION`, `S3_COPY_ACCESS_KEY_FILE`, `S3_COPY_SECRET_KEY_FILE` (the header explains each), and `BACKUP_COPY_HOOK=/opt/apps/people-pulse/deploy/mysql/copy-hook-s3.sh` (`chmod +x` it). It was tried on 2026-12-13 against a local MinIO: the upload read back identical, a wrong key and a missing bucket failed. It has never run against a real provider. The script refuses a curl 7 (7.76 signed uploads wrongly here; check `curl --version` on the server).

To stop: `systemctl disable --now pp-mysql-backup.timer`.

**Installing the three timers in one step, and checking their age (S-273, wave 9).** `bash mysql/install-timers.sh --dry-run` prints every step (copy the seven units, `daemon-reload`, `enable --now` of the backup, check and log timers) and changes nothing; with no option it does the same. `sudo bash mysql/install-timers.sh --yes` does it; `--remove --yes` undoes it; `--unit-dir` and `--no-systemctl` copy into a throw-away folder. It is not run by any deploy. `bash mysql/backup-age.sh` prints how long ago the last backup and the last shipped log were made (the time written inside `LAST_SUCCESS`), and exits 1 when either is past its limit (`BACKUP_MAX_AGE_HOURS`, default 36; `BINLOG_MAX_AGE_MINUTES`, default 10), when a run failed, or when none is recorded. It checks the records on this server only: it does not prove that a copy exists anywhere else. A blank drill report is in `mysql/drills/RESTORE-DRILL-REPORT-SAMPLE-TEMPLATE.md`. Tests: tests/backend/backupTimers.test.ts (E2E-516, E2E-517).

### Rebuild on a different computer, from the bucket copies (2026-12-24)

Run on the owner's Windows PC with Docker, from the two bucket copies of 2026-12-23 (`pp-20261223T164406Z.sql.gz.enc`, 14 MB, and `pp-app-20261223T202748Z.tar.gz.enc`, 1.1 GB), with the backup key and `CIVIC_DEV_MASTER_KEY` the owner keeps off the server. New passwords and certificate, empty volumes, image of release `3854ac02d8d9`.

**Result: passed.** Ready (`/readyz` 200) 327 s after starting from empty volumes, after 203 s to fetch the two files. All 115 tables present; only `audit_log`, `mhub_news` and `rate_events` differed from the live server, which had kept running. Every stored phone and e-mail field decrypted (2 accounts), and all 164,673 audit entries had unbroken links, right row hashes and digests that match the master key. All copies, keys and the rebuilt app were deleted afterwards.

**Found:**

* `app-volume.sh load` **stalled on Windows**: streaming the 1.1 GB copy into a container stopped at about 860 MB and left Docker Desktop not answering until it was restarted. The files were then unpacked to disk (1.2 GB), copied in with `docker cp` and unpacked inside the container. The script as written is **not** proven for a copy of this size on Windows, and it has not been tried on a new Linux server. **Fixed the same day:** `load` now mounts the unpacked copy into the container instead of streaming it; 1.1 GB of made-up files loaded in 29 s on the same PC, all identical. Still not run on a Linux server.
* **`staging.env` is in no backup.** The rebuild wrote it from `staging.env.example`, the master key and `switch.sh`. A real recovery must also re-enter the mail vendor key and sender, the grievance contact and the e-mail budget.

**Recovery targets:** the owner accepted on 2026-12-24 that weekly backups can lose up to 7 days of data (`DECISIONS.md`); recovery within 4 hours is unchanged.

**S-273 closed (2026-12-24):** the owner took point-in-time restore out of the story. The log-shipping scripts below stay, but have never run against the server.

**Not covered:** getting a new server, DNS and its certificate, reaching the bucket with the server gone (the files were fetched through the server, so its bucket key stayed there), a sign-in with a real account, and sending mail.

### Point-in-time restore: shipping the binary logs

For the target of decision D6 (lose at most 5 minutes) the logs must leave the server between two dumps. Set `BACKUP_COPY_HOOK` first (the same hook and settings file as the dumps), then as root:

```sh
cd /opt/apps/people-pulse/deploy
cp mysql/systemd/pp-mysql-binlog.service mysql/systemd/pp-mysql-binlog.timer /etc/systemd/system/
systemctl daemon-reload
systemctl start pp-mysql-binlog.service && bash mysql/binlog-ship.sh check     # exit 0
systemctl enable --now pp-mysql-binlog.timer
```

Then take one dump (`bash mysql/backup-run.sh`): only a dump made by this version of `dump.sh` records where the logs continue from. Local copies are kept 15 days in `mysql/binlogs` (`BINLOG_KEEP_DAYS`); the destination's retention must keep logs at least as long as the oldest dump you may roll forward. A quiet server writes no new file (not so with a read replica in use: its heartbeat writes every second). `binlog-ship.sh check` fails after 10 minutes without a complete run (`BINLOG_MAX_AGE_MINUTES`); no timer runs that check for you, so point the outside monitor at it. The logs hold account statements and resident records: the files are encrypted with `backup.key`, treat them like the dumps. The restore is in `docs/RUNBOOK.md` section 13.

## Not covered

No off-server destination yet (without one, point-in-time restore does not survive losing the server), no replica, no monitoring of the MySQL container, no automatic certificate renewal (the certificate lasts 825 days; `mysql/server-cert.sh` signs a new one, `mysql/rotate-ca.sh` replaces the authority: `docs/RUNBOOK.md` section 11), no load test on the server, and no review of concurrent writes beyond the existing tests (SQLite allowed one writer at a time; MySQL does not).
