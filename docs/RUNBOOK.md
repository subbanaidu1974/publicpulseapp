# Operations runbook

Covers backups and key escrow (S-68), restore drills, migration drift and rollback (S-72), first-response checks (S-67), and, for stores on MySQL, restore, going back, deploys with upgrades, failover and rotation (S-273, S-276: sections 8 and 10 to 13; each step says whether it was rehearsed). Breach handling is in `docs/BREACH_RUNBOOK.md`; deployment in `docs/DEPLOYMENT.md`.

## 1. Backups

Rehearsal status: run locally on 2026-12-15 at 56079bf (see the command below); the off-site copy and the daily schedule are not rehearsed

What: an online, consistent copy of EACH of the four civic stores (identity, issues, survey, audit; `docs/STORES.md`; `VACUUM INTO`, safe while serving), each encrypted with AES-256-GCM and written as `civic-<UTC timestamp>.<store>.db.enc`, plus ONE `civic-<timestamp>.manifest.json` listing all four (file names, sizes, sha256 of each encrypted file, per-table row counts per store, audit head). The four files are taken one after the other, not as one point in time; that is deliberate, since no query ever joins across stores. The key never appears in the manifest, logs or script output.

```
npm run backup                 # tsx scripts/backup.ts   (container: node dist/scripts/backup.cjs)
# env: CIVIC_DB (or CIVIC_IDENTITY_DB / CIVIC_ISSUES_DB / CIVIC_SURVEY_DB / CIVIC_AUDIT_DB), CIVIC_BACKUP_KEY (required in production), CIVIC_BACKUP_DIR (default data/backups), CIVIC_BACKUP_KEEP (default 14)
```

Rehearsal status: run locally on 2026-12-15 at 56079bf: `npm run backup` against a throwaway folder with the public dev backup key wrote four encrypted files and a manifest (rotated=0). Not run on any server, with the real key, or with `PP_AUDIT_STORE=data`.

- **After the audit cutover** (`PP_AUDIT_STORE=data`) the same command also dumps the live audit database (needs `MYSQL_BACKUP_URL`, optional `MYSQL_BACKUP_CONTAINER` and `MYSQL_BACKUP_DIR`) and exits 3 if it could not, because the SQLite audit file in the set is then frozen. Treat exit 3 as a failed backup. `--civic-only` skips the dump deliberately. See `docs/backend/AUDIT_STORE.md`.
- Schedule it from the host (cron, systemd timer or orchestrator), at least daily and before every deploy. The newest `CIVIC_BACKUP_KEEP` backup sets (four files and a manifest each) are kept; older ones are rotated away.
- Ship the backup directory off the host to storage in the same India region, with its own access controls. The encrypted files are safe to store there; the key is not.
- Without `CIVIC_BACKUP_KEY` a production run refuses. In non-production a public dev key is used and a warning is printed (no confidentiality; for tests only).
- Generate a key with `openssl rand -hex 32` (64 hex characters; base64 of 32 bytes also works).
- Media files under `CIVIC_MEDIA_DIR` and the anchor file are not inside the database; back those volumes up separately.

- The preview stack: the cron script, the copy to a second computer, photos and recordings in the set (`--with-files`), and rebuilding a server with `restore.cjs` are in `docs/BACKUP_SQLITE.md`.

## 2. Key escrow

Rehearsal status: not rehearsed (no key ceremony or escrow envelope exists; this is a people process)

The backup key protects every resident record in every backup. Losing it makes all backups unreadable; leaking it exposes them.

1. Generate the key on a trusted machine, not on the app host. Never paste it into chat, tickets or CI logs.
2. Split custody. Keep the working copy in the organisation's KMS/HSM or secret manager. Keep an offline escrow copy in two sealed envelopes held by two different named custodians (for example the Data Protection Officer and the engineering lead) in separate safes, so no single person can retrieve both.
3. Record in the access register: key id (first 8 hex characters of its sha256, never the key), date, custodians, rotation due date.
4. Rotate at least yearly, and on any suspected exposure or custodian change: generate a new key, take a fresh backup with it, verify it with a restore drill, then update the secret. Keep the old key until the last backup made with it has aged out of the retention window, then destroy it and record the destruction. Do not re-encrypt in place.
5. Break-glass: retrieving an escrow envelope needs both the incident commander and the DPO, is logged in the access register, and is followed by rotation.

## 3. Restore drill (monthly, and after any key or schema change)

Rehearsal status: run locally on 2026-12-15 at 56079bf (see the command below)

```
npm run restore-drill          # tsx scripts/restore-drill.ts [--file data/backups/civic-<timestamp>.manifest.json]
```

Rehearsal status: run locally on 2026-12-15 at 56079bf: `npm run restore-drill` against that backup printed `restore-drill: OK ... stores=4 tables=14 auditChecked=0`. That run was local only. It was also run on the real server, from the bucket: the restore drill from the bucket on 2026-12-17 (newest set, throwaway container, OK, 4 stores, audit chain verified) and again as part of the rebuild drill on 2026-12-21; both are recorded in `docs/BACKUP_SQLITE.md` ("real server" entries). Not covered: a different machine, the media set.

It decrypts the newest (or the given) backup set into temporary store files, checks every manifest sha256, compares per-table row counts of each store with the manifest, checks that no store holds another store's tables, then runs `verifyAuditChain` against the restored audit store. Exit code 0 means every check passed. Run it in its own process with the SAME `CIVIC_BACKUP_KEY` and the same key provider as the source system (audit digests are keyed, so a different key provider reports the chain as edited). Record date, backup file, result and who ran it in the drill log. A drill that has never passed means you do not have a backup.

Failure meanings: "manifest sha256" = file damaged or tampered with in storage; "authentication failed" = wrong key or modified bytes; "table x: manifest N rows" = incomplete restore; "audit chain" = the data in the backup was edited, or the key provider differs. Treat an audit-chain failure on production data as an incident (BREACH_RUNBOOK).

## 4. Restore for real

Rehearsal status: run on the real server on 2026-12-21 (recorded in docs/BACKUP_SQLITE.md): the rebuild drill restored the newest bucket set with `restore.cjs` into an empty throwaway container, then started the app on it in DEVELOPMENT mode with dummy providers and `/readyz` was OK. NOT covered: a different machine, the media set, a production-mode start, sign-in, a report with a photo. Earlier it was also run in the SYNTHETIC rehearsal of `docs/BACKUP_SQLITE.md` section 6, on local containers.

1. Stop the app. Keep the damaged store files (`civic.identity.db`, `civic.issues.db`, `civic.survey.db`, `civic.audit.db`, and their `-wal`, `-shm`) aside for forensics.
2. Run the drill (`node dist/scripts/restore-drill.cjs`) first, to prove the chosen backup is good.
3. Run `node dist/scripts/restore.cjs` (`--dir` or `--file` to choose the set). It runs the drill again, then writes the four store files to their live paths and, for a set taken with `--with-files`, the photos and recordings; it refuses where a store file already exists. It needs the same `CIVIC_BACKUP_KEY` and `CIVIC_DEV_MASTER_KEY` (or key provider) as the source. A whole new server: `docs/BACKUP_SQLITE.md` section 5. One store can be restored alone: `restoreBackup({ file, key, dest })` from `server/civic/backup.ts` decrypts a single `.enc`. Or restore the pre-migrate copies (section 5). A backup taken BEFORE the store split is a single `civic-<ts>.db.enc`: decrypt it with `restoreBackup` to the `CIVIC_DB` path and start the app; it is imported into the four stores once.
4. Start the app and check `/readyz` is 200. Check the audit anchors still match (the verify job alarms otherwise). Record the incident and the data-loss window.

## 5. Migrations: drift and rollback

Rehearsal status: not rehearsed in this walk

- Each store has its own `migrations` table and runner. Every applied migration stores `sha256(sql)` in it. At startup, if the SQL of an applied migration no longer matches, the server refuses to start with "civic migration drift". Cause: someone edited an already-applied migration. Fix: restore the original text and add a NEW migration for the change. `CIVIC_ALLOW_DRIFT=1` overrides it for an emergency start (it warns, and `/readyz` still reports the drift); remove it afterwards.
- Rows written before checksums existed are stamped on the first start after upgrading.
- Before pending migrations are applied to a non-empty file database, `<store dir>/backups/pre-migrate-<timestamp>.db` (identity) or `pre-migrate-<store>-<timestamp>.db` (issues, survey, audit) is written for each store that has pending migrations (newest 5 per store kept). It is plaintext SQLite, exactly as sensitive as the live file: keep the directory on the encrypted volume with the same permissions. Disable only with `CIVIC_PREMIGRATE_BACKUP=0`.
- Rollback of a bad deploy that ran a migration: stop the app, deploy the previous build, move the live DB aside, copy the latest `pre-migrate-*.db` of the affected store to that store's live path, start, check `/readyz`. Data written after the migration started is lost; if that matters, restore from the newest encrypted backup instead and replay what you can. Migrations are forward-only; there are no down scripts.

## 6. First-response checks

Rehearsal status: not rehearsed in this walk (no server was queried)

| Symptom | Look at |
|---|---|
| Site down or 5xx | `/healthz`; container logs (JSON; find the `reqId` from a user report or the `X-Request-Id` response header) |
| `/readyz` 503 | The failing check in the JSON body: `db`, `migrations` (pending or drift), `auditChain` (alarm), `identityStore` / `issuesStore` / `surveyStore` / `auditStore` (does not answer, or its migrations are pending or changed; the error text is in the log, not in the body) |
| `sharedStore` `ok: false` in `/readyz` (still 200) | The shared operations store does not answer: leased jobs wait and the API limit is enforced per server only. Fix the store; nothing needs a restart |
| `objectStore` or `contentStore` `ok: false` in `/readyz` (still 200 unless `READY_REQUIRE_OBJECT_STORE=1`) | Only with `MEDIA_UPLOADS_ENABLED=1`. The object store did not answer a read, or refused the small probe write and delete (key `health/readyz-probe`, tried at most once a minute), or the media content database did not answer. Uploads and media reads fail until it is fixed; the rest of the site serves. The error text is in the log, not in the body |
| `auditChain` alarm | Do not restart to clear it. Open `docs/BREACH_RUNBOOK.md`; compare the DB with the latest anchor and the newest backup |
| Jobs failing | `/metrics`: `pulse_job_last_ok{job="..."} 0`; the admin endpoint `/api/v1/civic/ops/jobs` shows the last error text |
| `/readyz` `info.dataFreshness.raised` | `GET /api/v1/data-freshness` lists stale datasets; refresh with `npm run refresh:data` (docs/DATA_REFRESH.md); undo with `-- --rollback` |
| Startup refuses in production | The message lists each guard that failed (docs/DEPLOYMENT.md section 1) |
| `slow query` in the log, `pulse_db_slow_queries_total` rising | A database call took `CIVIC_SLOW_QUERY_MS` (default 500) or longer. The line has the statement without values. Databases wrapped by `server/data/observe.ts` are timed: the shared operations store and, from the integration, the identity, issues, audit and survey handles of the data layer (`store` label), the media content database (`content`) and the idempotency store. Code that still uses the synchronous legacy handle is not timed |

## 7. Alerts

Rehearsal status: not rehearsed (`npm run ops:alerts` needs a running server)

`npm run ops:alerts -- --url http://127.0.0.1:3000/metrics --wait 60` evaluates the rules in `server/shared/alerts.ts` against one server (exit 0 quiet, 1 firing, 2 metrics unreadable; set `METRICS_TOKEN` when the server requires it). Without `--wait`, counter rules look at totals since the server started. It only prints. Nothing delivers an alert to a person yet: that needs a monitoring system and a channel, which have not been chosen, and the thresholds are proposals. Metrics are per process, so run it against every server.

## 8. MySQL backup, point-in-time restore and drill

Rehearsal status: not rehearsed (needs the MySQL tools or a container, which were not started in this walk; point-in-time restore of this tool is blocked, as the text says)

This is the tool `npm run backup:mysql`, for any MySQL server it can reach. The staging set-up on the VPS has its own dump, restore and timer (section 13). **Targets (decision D6): lose at most 5 minutes of data, recover within 1 hour.** How the staging set-up works toward them is in section 13.

```
# env: MYSQL_BACKUP_URL, MYSQL_BACKUP_CONTAINER (when the tools are in a container), CIVIC_BACKUP_KEY
npm run backup:mysql -- backup  --databases <db>,<db>            # one encrypted dump per database + manifest; keeps 14 sets
npm run backup:mysql -- verify  --file <set>.manifest.json       # sha256 and authentication of every file
npm run backup:mysql -- restore --file <set>.manifest.json --database <db> --into <new db>
npm run backup:mysql -- pitr    --file <set>.manifest.json --database <db> --into <new db> --until 2026-12-05T10:15:00Z
npm run backup:mysql -- drill   --prefix drill_ --rows 100000    # synthetic data, timed, drops what it creates
```

Rehearsal status: not rehearsed (needs the MySQL tools or a container; not started in this walk)

- A restore always goes into a NEW database; point the app at it only after checking it. Key custody is as in section 2.
- Each dump is one consistent snapshot of its database (the stores have no cross-database joins). Recording the binary log position takes a global read lock for a moment at the start of each dump.
- `pitr` replays that database's changes from the binary log, up to but not including the given second. It needs `mysqlbinlog` where the other tools run. **This tool's point-in-time restore is blocked and has never run** (the staging set-up has its own, without `mysqlbinlog`: section 13): neither MySQL image on the development machine ships `mysqlbinlog` (`mysql:8.4`, 8.4.13, and `mysql:8.0.42`, checked 2026-12-13), and none was downloaded. It needs the owner's approval to get the tool (Oracle's client package or a managed service's own recovery). The drill says so and exits 3. With this tool alone, a restore loses everything since the last dump. A schema change that names the database inside its statement is not redirected to the new database.
- Point-in-time restore reads the binary logs ON the server. Losing the server's disk loses them. Meeting a 5 minute loss target after that needs the logs copied off the host every few minutes: `mysql/binlog-ship.sh` does that for the staging set-up (section 13).
- Not in a dump: MySQL users and grants, server settings, uploaded files on disk, key material.
- Schedule `backup` at least daily from the host and keep `binlog_expire_logs_seconds` longer than the oldest backup you may roll forward. Alerting for the scheduled dump of the staging set-up is `BACKUP_ALERT_HOOK` (section 13); this tool has none.
- Measured on a developer laptop on 2026-12-05 with synthetic data (100,000 + 100,000 rows, 22 MB of dump): backup 0.5 s, restore 2.9 s, comparing every row 7.6 s. This says nothing about production size or hardware. Run the drill monthly on the real infrastructure and record the result.

## 9. Restore, as run on 2026-12-05 (SQLite stores)

Rehearsal status: run locally on 2026-12-15 at 56079bf (the two commands below, as in sections 1 and 3)

The commands of sections 1 and 3 were run on a developer laptop against throwaway stores (`CIVIC_DB`, `CIVIC_BACKUP_DIR`, `CIVIC_AUDIT_ANCHOR_FILE` and `CIVIC_MEDIA_DIR` pointed at an empty scratch folder, the public dev backup key):

```
npm run backup          # four .enc files and one manifest written, rotated=0
npm run restore-drill   # restore-drill: OK ... stores=4 tables=14 auditChecked=0
```

Rehearsal status: run locally on 2026-12-15 at 56079bf: both commands (`npm run backup`, `npm run restore-drill`), output as in sections 1 and 3

The stores held a handful of rows, so this proves the commands work and says nothing about time at production size. The drill is not yet scheduled anywhere, and nobody has run it on the real host with the real key.

## 10. Failover

Rehearsal status: not rehearsed in this walk (the text names an earlier rehearsal on one machine; it was not re-run)

**Not rehearsed on real infrastructure.** Today there is one app server and SQLite files on one volume, so app failover means starting the same image on another host with the volume (or the newest backup set, section 4) and the same environment.

| Loss | What to do | Rehearsed |
|---|---|---|
| App server, volume intact | Start the image elsewhere with the same volume and `CIVIC_*` settings, check `/readyz` (200 only when the database is reachable, no migration is pending or drifted and the audit chain is not alarming; `docs/DEPLOYMENT.md` section 11), move the proxy. With several servers the proxy skips one that fails `/readyz` (`proxy_next_upstream`); replace it | no (several servers behind the proxy: `npm run deploy:rehearse`) |
| Database server, with a replica | Promote the replica (below) | locally (15 s from the primary being killed to a sign-in) |
| Database server, no replica | Restore the newest dump into an empty server (section 13, "Restore"). On another host, its certificate must name the host you use (`mysql/server-cert.sh`), and the `PP_DB_<STORE>_URL` settings must point at it | locally, onto the same host name |
| Read replica of the issue lists | Nothing to do: the app stops reading a replica that is more than 5 s behind, stopped or not answering, and reads the primary. Unset `CIVIC_ISSUES_READ_DB_URL` and restart to stop using it | rehearsed on one machine (`scripts/read-perf-replica.ts`) |

**No replica exists on any server.** Setting one up and promoting it was rehearsed on one machine (`deploy/mysql/drills/rehearse.sh main`, the steps and exact statements are its "failover to a replica" part):

1. Set up, before anything fails: a second MySQL with its own `--server-id`, the same init SQL and a certificate for its name (`mysql/server-cert.sh`); a `pp_repl` user (`REPLICATION SLAVE`, `REQUIRE SSL`) on the primary; `CHANGE REPLICATION SOURCE TO ... SOURCE_SSL=1, SOURCE_SSL_VERIFY_SERVER_CERT=1` (its password may have at most 32 characters); seed it with `mysqldump --single-transaction --source-data=1` of the four databases (the same trigger clean-up as `mysql/dump.sh`); run the `db-users` job against it (a dump holds no users); `START REPLICA`; `SET PERSIST super_read_only = ON`.
2. Watch `SHOW REPLICA STATUS` (both threads running) and alert on it. The app has its own check: while `CIVIC_ISSUES_READ_DB_URL` is set it writes a heartbeat row on the primary every second and reads the replica only while the row there is at most 5 s old. The log says `read-only database is behind or does not answer, public reads use the primary` and, when it recovers, `read-only database is current, public reads use it`. A replica that stays behind costs no correctness, only the offload. On a switched store run `db:migrate` first (it creates `read_heartbeat`). A takedown can show in the public list for up to 5 s from the replica, on top of the 60 s cache.
3. Primary lost: **make sure it cannot come back and take writes**, then on the replica `STOP REPLICA IO_THREAD`, wait until the status says it has read all of the relay log, `STOP REPLICA; RESET REPLICA ALL; RESET PERSIST super_read_only; SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF`.
4. Point the `PP_DB_<STORE>_URL` lines of `staging.env` at the new host and start the app (`up -d --no-deps app`); check `/readyz` and sign in.
5. After it: the jobs in `docker-compose.mysql.staging.yml`, the deploy's database upgrade and `mysql/dump.sh` (`DUMP_SERVICE`) still name `mysql`; point them at the new server before the next deploy or backup. Rebuild the old primary as the new replica; never restart it as it was.

Replication is asynchronous: the last transactions before a crash can be lost, and the rehearsal (one idle machine, two accounts) proves nothing about how many. A replica on the same VPS protects against a broken database volume or container, not against losing the server. Recovery targets (lose under 5 minutes, recover in under 1 hour) are lead-decided (`docs/decisions/WAVE8_DECISIONS.md` D6), not reviewed by the owner.

## 11. Key rotation

Rehearsal status: not rehearsed in this walk (the text names earlier local rehearsals with the app running; they were not re-run, and none ran on a server)

- Backup key: section 2 (new key, fresh backup, drill with it, switch the secret, keep the old key until its last backup ages out). The staging set-up's `mysql/secrets/backup.key` is a second backup key with the same rules: keep the old one as long as a dump made with it exists. Not rehearsed.
- Phone hash, pseudonyms, session and other per-purpose keys: `docs/PROVIDERS.md` section "Rotation" lists what each costs and the online procedure (`rotate`, dry run of `rehashTable`, real run, `retire`). The `audit` purpose is not rotated. Tested in `tests/civic/hardening/rotation.test.ts`; never done on production data.
- Database passwords, staging set-up (`deploy` folder; `<who>` is `identity`, `issues`, `survey`, `audit`, `audit_redact`, `audit_verify` or `migrate`). **Rehearsed locally with the app running; never on a server.** One app container, so `/readyz` was not 200 for about 1 to 4 s while it restarted.

```sh
bash mysql/rotate-password.sh begin <who>    # new password, old one still accepted; secrets files and staging.env updated, app restarted
# check /readyz and sign in; for "migrate" run: $DC run --rm db-migrate
bash mysql/rotate-password.sh finish <who>   # the old password stops working
```

Rehearsal status: not rehearsed in this walk (needs the deploy stack and its containers; the text names an earlier local rehearsal)

  The script changes nothing, and says why, when a file it would write is missing, a password line it needs is not there, or a password comes from a mounted file (`<NAME>_FILE`) other than these (next paragraph). Copy `deploy/mysql/` to the server first: a deploy sends only `dump.sh`. With several servers, or an app set up another way: `ALTER USER u IDENTIFIED BY '<new>' RETAIN CURRENT PASSWORD`, give each server the new `PP_DB_<STORE>_PASSWORD` (or `_FILE`, `docs/backend/DB_SECURITY.md`) and restart them one at a time, then `ALTER USER u DISCARD OLD PASSWORD` (the statements are tested in `tests/backend/dbSecurity.test.ts`; the rolling restart for this was not rehearsed). Change `PP_MIGRATE_<NAME>_PASSWORD` of the migration job with them.
  If the switch was run with `SECRET_FILES=1`, the app's database passwords are files in its volume, not lines in `staging.env`. `rotate-password.sh` handles them the same way (it rewrites the file and restarts the app). A copy of the volume (`app-volume.sh save`) contains them, encrypted with `backup.key`. To go back to `staging.env`: copy the `PP_DB_..._PASSWORD=` lines of `mysql/secrets/app.env` into `staging.env`, remove the `PP_DB_..._PASSWORD_FILE=` lines, restart the app. Rehearsed locally only (`deploy/mysql/drills/secret-files.sh`). A `_FILE` that points anywhere else is rotated by hand.
- A leaked database password: `bash mysql/rotate-password.sh leaked <who>`. The old password stops at once, that user's sessions are ended, the app restarts. **Rehearsed locally:** the step took 10 to 17 s, `/readyz` was not 200 for 2 to 5 s of it.
- Database certificate authority: `bash mysql/rotate-ca.sh prepare`, then `switch`, then `finish`, checking the site between them. **Rehearsed locally with the app running:** 1 to 3 s of `/readyz` failures per step, and afterwards the first authority no longer verified the server. Keep a copy of `mysql/secrets/` until you have finished. A replica or a second database server needs its own new certificate between `prepare` and `finish`.
- MySQL root password: not scripted and not rehearsed (`docs/backend/DB_SECURITY.md`).
- The audit key is never rotated (it would break verification of the chain).
- After any rotation: take a backup, run `npm run restore-drill`, record who and when in the access register.

## 12. Incident

Rehearsal status: not rehearsed (no incident exercise has been run with people)

Order: (1) look, (2) contain, (3) fix, (4) write it down. **No incident exercise has been run with people.**
1. Look: section 6 table, `/readyz` (the failing check is named in the body), `/metrics` from loopback (`pulse_audit_chain_alarm`, `pulse_job_last_ok`, 5xx share), JSON logs on stdout filtered by `reqId`; for MySQL, `$DC logs mysql` and `bash mysql/backup-run.sh check`.
2. Contain:

| What happened | Do | Rehearsed |
|---|---|---|
| A bad release | Roll back, do not patch under pressure: the previous image tag, one server at a time (`docs/DEPLOYMENT.md` section 9). After a release that upgraded a switched store, a release built before 2026-12-13 does not start again: fix forward (section 13) | with several servers, locally (`npm run deploy:rehearse`) |
| Database password leaked | `mysql/rotate-password.sh leaked <who>` (section 11) | locally |
| `staging.env` or `mysql/secrets/` leaked, or the host was entered | Treat every secret in them as leaked: each database user (`leaked`), the certificate authority (section 11), the backup keys (section 2), the root password; keys per purpose per `docs/PROVIDERS.md`. `docs/BREACH_RUNBOOK.md` | the database users and the authority only |
| `auditChain` alarm | Do not restart to clear it: `docs/BREACH_RUNBOOK.md` | no |
| Database does not answer, or data is damaged | Section 10, or restore (section 13) into an empty server. Keep the damaged volume | restore locally |
| Capacity or overload | `docs/DEGRADED_MODE.md` | no |

3. Fix: a failed migration is not rolled back by MySQL; follow `docs/backend/MIGRATIONS.md`, fix the migration, run the job again. A restore always goes into an empty server or a new database first.
4. Write down the time, what was seen, what was done and the data-loss window as you go; afterwards a blameless review with the owner.

Who is called, and the contact details, are not in this repository: the owner has not named an on-call person (open). The on-call name lives in one place, `docs/ONCALL.json`, and is still a placeholder; this runbook never repeats a name or number.

## 13. Stores on MySQL: backup, restore, going back, deploy (the staging set-up)

Rehearsal status: not rehearsed in this walk (the text names earlier local rehearsals with `deploy/mysql/drills/rehearse.sh`; nothing here has run on a server)

For the set-up of `docs/backend/MYSQL_ON_VPS.md`, in the `deploy` folder, with `APP_IMAGE` and `DC` set as there. **Nothing here has been run on a server.** "Rehearsed" means `bash deploy/mysql/drills/rehearse.sh main` on one developer machine, with throwaway data and the staging compose files.

**What a recovery needs, and where it must be kept.** Losing the server loses anything that is only on it. Keep copies elsewhere of:

1. the dumps (`mysql/dump.sh`, daily by timer), and `mysql/secrets/backup.key`, apart from each other;
2. the app volume (`bash mysql/app-volume.sh save`): the SQLite files the stores were switched from, the record of the switch, and every store still on SQLite. Take it after the switch and after every release; `npm run backup` in the app covers the live SQLite stores daily;
3. `staging.env` and `mysql/secrets/` (the passwords, the authority's key, and `CIVIC_DEV_MASTER_KEY`, without which the restored data cannot be read).

**Point-in-time restore** (rehearsed on one machine: `rehearse.sh pitr`). `mysql/binlog-ship.sh`, every 4 minutes by timer (`docs/backend/MYSQL_ON_VPS.md`), closes the binary log, encrypts it and hands it to `BACKUP_COPY_HOOK`. `mysql/pitr.sh` loads a dump and replays those logs with MySQL's own replication applier, up to the newest one or up to a moment.

After losing the server, fetch the newest dump, the app volume copy and every `pp-binlog-*` file into one folder, then use these in place of the `restore.sh` line below:

```sh
export APP_IMAGE=<image of the release>                                  # pitr.sh reads the logs with its Node
$DC up -d --wait mysql                                                   # empty
bash mysql/pitr.sh <folder>/pp-<stamp>.sql.gz.enc <folder> latest        # or a time: 2026-12-14T10:15:00Z
$DC run --rm db-users                                                    # then the app volume, start, check, and a new dump at once
```

Rehearsal status: not rehearsed in this walk (needs the deploy stack; the text names an earlier local rehearsal of point-in-time restore)

To undo damage (a wrong delete, a tampered table) while the old server still exists: stop the app, run `bash mysql/binlog-ship.sh` so the latest changes are in a copy, and restore into a NEW server or a new database volume (keep the old one), with the time just before the damage. Only what was committed before that time comes back; everything after it, including good changes, is lost. `pitr.sh` refuses: a server with People Pulse tables, a time before the dump, a time the copied logs do not reach, a missing or gapped run of logs, a cut-short file, and a dump made before 2026-12-14 (it records no log position). With `latest` it cannot know of a log you did not fetch: compare the last file with the destination's listing.

**One database server.** `binlog-ship.sh` and `pitr.sh` cover the one `mysql` service of this set-up. With the audit or identity database on a server of its own, that server's logs are not shipped and nothing here replays them: not built.

**How much can be lost.** A committed change waits for the next run: up to 4 minutes, plus the run and the upload. With no copy hook the logs stay on the server and losing it loses them: then D6 is not met, however often the timer runs. A failed upload also widens the gap until a later run succeeds; the alert hook is told at the first failure and hourly after that.

Measured on 2026-12-14 on one developer machine (100,000 added rows in each of the four databases, logs every 240 s, the server destroyed just before a run, the copy hook copying to a local folder): **the last 229 s of changes were lost (target 300) and a user was signed in 121 s after the loss (target 3600)**; a second restore to the moment before a deliberate wrong delete brought the rows back and nothing later. That is one run of the worst case of the timer. It leaves about a minute of margin for the upload to a real destination, which was not there to measure; the recovery time leaves out noticing the loss, getting a new host and fetching the copies.

**Alerting and the off-server copy.** `BACKUP_ALERT_HOOK` and `BACKUP_COPY_HOOK` in `/etc/people-pulse-backup.env` (`docs/backend/MYSQL_ON_VPS.md`). Neither is configured: the owner has chosen no destination.

**Restore after losing the server** (rehearsed; the rehearsal recreated the database and app volumes on the same machine):

```sh
# on the new server: the deploy folder, staging.env and mysql/secrets/ put back from their copies; the image of the release
$DC up -d --wait mysql                        # empty; creates the databases and pp_migrate
bash mysql/restore.sh <pp-...sql.gz.enc>      # refuses a server that has tables, and a file that is cut short
$DC run --rm db-users                         # a dump holds no users or grants
bash mysql/app-volume.sh load <pp-app-...tar.gz.enc>
$DC up -d --wait app                          # then /readyz, sign in
```

Rehearsal status: not rehearsed in this walk (needs the deploy stack; the text names an earlier local rehearsal)

In the rehearsals of 2026-12-13 and 14 (118 tables, 100,000 added rows in each of the four databases, 35 MB encrypted): MySQL up 22 s, dump loaded 45 to 80 s, users 3 to 5 s, and 2.5 to 5 minutes from empty volumes to a signed-in user (the slowest run had a test suite running beside it), with every table's checksum as before. It says nothing about production size, a new host's set-up time, or fetching the copies.

`app-volume.sh load` needs free disk of about the size of the app copy, beside the file or under `RESTORE_TMP`: it unpacks it there, unencrypted, and removes it when it ends (if the script is killed outright, delete the `pp-app-load.*` folder by hand).

**Without a copy of the app volume** (rehearsed): the app refuses to start ("is not a copy of the SQLite store"), because the new volume has no record that the stores were switched. After restoring MySQL as above, write the record and start:

```sh
$DC create app && $DC cp mysql/secrets/certs/ca.pem app:/var/lib/pulse/db-ca.pem
$DC run --rm --no-deps --entrypoint sh app -c 'd=$(date -u +%Y-%m-%dT%H:%M:%SZ); printf "{\"identity\":\"%s\",\"issues\":\"%s\",\"survey\":\"%s\"}\n" "$d" "$d" "$d" > /var/lib/pulse/store-cutover.json'
$DC up -d --wait app
```

Rehearsal status: not rehearsed in this walk (needs the deploy stack; the text names an earlier local rehearsal)

Do this only for stores that really were switched and whose MySQL databases you have just restored: the record switches off the check that the database is a copy of the SQLite file. It needs a release from 2026-12-13 or later: an older one also refuses over the column `ivr_call.dialect`, which a new SQLite file does not have. Everything that was only in the volume (content, history, media files) is gone.

**Going back to SQLite** (rehearsed): `docs/backend/MYSQL_ON_VPS.md`, "Going back". To switch again afterwards, empty the databases first (`cutover wipe`); also rehearsed.

**Deploy with upgrades** (not rehearsed by this drill): `docs/DEPLOYMENT.md` section 8, "In the deploy pipeline": when the new image says a database is behind, the deploy dumps, migrates, runs `db-users` and then replaces the app. It is tested with stubs only (`deploy/vps/test/db-upgrade-test.sh`) and has never run on a server. Before the first such release: run `bash mysql/dump.sh` and `bash mysql/app-volume.sh save` yourself and copy both off the server.

## 14. Other runbooks (not walked here)

Rehearsal status: not rehearsed in this walk. These files belong to other work and were not changed or run here: `docs/backend/MYSQL_ON_VPS.md`, `docs/backend/MIGRATIONS.md`, `docs/backend/DB_SECURITY.md`, `docs/backend/CUTOVER.md`, `docs/backend/MEDIA_STORAGE.md`, `docs/DEPLOYMENT.md`. The restore rehearsal of S-273 (wave 9) had not been handed over when this walk was made; until it is, treat every command in those files as not rehearsed by this walk.
