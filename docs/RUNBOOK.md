# Operations runbook

Covers backups and key escrow (S-68), restore drills, migration drift and rollback (S-72), and first-response checks (S-67). Breach handling is in `docs/BREACH_RUNBOOK.md`; deployment in `docs/DEPLOYMENT.md`.

## 1. Backups

What: an online, consistent copy of EACH of the four civic stores (identity, issues, survey, audit; `docs/STORES.md`; `VACUUM INTO`, safe while serving), each encrypted with AES-256-GCM and written as `civic-<UTC timestamp>.<store>.db.enc`, plus ONE `civic-<timestamp>.manifest.json` listing all four (file names, sizes, sha256 of each encrypted file, per-table row counts per store, audit head). The four files are taken one after the other, not as one point in time; that is deliberate, since no query ever joins across stores. The key never appears in the manifest, logs or script output.

```
npm run backup                 # tsx scripts/backup.ts   (container: node dist/scripts/backup.cjs)
# env: CIVIC_DB (or CIVIC_IDENTITY_DB / CIVIC_ISSUES_DB / CIVIC_SURVEY_DB / CIVIC_AUDIT_DB), CIVIC_BACKUP_KEY (required in production), CIVIC_BACKUP_DIR (default data/backups), CIVIC_BACKUP_KEEP (default 14)
```

- **After the audit cutover** (`PP_AUDIT_STORE=data`) the same command also dumps the live audit database (needs `MYSQL_BACKUP_URL`, optional `MYSQL_BACKUP_CONTAINER` and `MYSQL_BACKUP_DIR`) and exits 3 if it could not, because the SQLite audit file in the set is then frozen. Treat exit 3 as a failed backup. `--civic-only` skips the dump deliberately. See `docs/backend/AUDIT_STORE.md`.
- Schedule it from the host (cron, systemd timer or orchestrator), at least daily and before every deploy. The newest `CIVIC_BACKUP_KEEP` backup sets (four files and a manifest each) are kept; older ones are rotated away.
- Ship the backup directory off the host to storage in the same India region, with its own access controls. The encrypted files are safe to store there; the key is not.
- Without `CIVIC_BACKUP_KEY` a production run refuses. In non-production a public dev key is used and a warning is printed (no confidentiality; for tests only).
- Generate a key with `openssl rand -hex 32` (64 hex characters; base64 of 32 bytes also works).
- Media files under `CIVIC_MEDIA_DIR` and the anchor file are not inside the database; back those volumes up separately.

## 2. Key escrow

The backup key protects every resident record in every backup. Losing it makes all backups unreadable; leaking it exposes them.

1. Generate the key on a trusted machine, not on the app host. Never paste it into chat, tickets or CI logs.
2. Split custody. Keep the working copy in the organisation's KMS/HSM or secret manager. Keep an offline escrow copy in two sealed envelopes held by two different named custodians (for example the Data Protection Officer and the engineering lead) in separate safes, so no single person can retrieve both.
3. Record in the access register: key id (first 8 hex characters of its sha256, never the key), date, custodians, rotation due date.
4. Rotate at least yearly, and on any suspected exposure or custodian change: generate a new key, take a fresh backup with it, verify it with a restore drill, then update the secret. Keep the old key until the last backup made with it has aged out of the retention window, then destroy it and record the destruction. Do not re-encrypt in place.
5. Break-glass: retrieving an escrow envelope needs both the incident commander and the DPO, is logged in the access register, and is followed by rotation.

## 3. Restore drill (monthly, and after any key or schema change)

```
npm run restore-drill          # tsx scripts/restore-drill.ts [--file data/backups/civic-<timestamp>.manifest.json]
```

It decrypts the newest (or the given) backup set into temporary store files, checks every manifest sha256, compares per-table row counts of each store with the manifest, checks that no store holds another store's tables, then runs `verifyAuditChain` against the restored audit store. Exit code 0 means every check passed. Run it in its own process with the SAME `CIVIC_BACKUP_KEY` and the same key provider as the source system (audit digests are keyed, so a different key provider reports the chain as edited). Record date, backup file, result and who ran it in the drill log. A drill that has never passed means you do not have a backup.

Failure meanings: "manifest sha256" = file damaged or tampered with in storage; "authentication failed" = wrong key or modified bytes; "table x: manifest N rows" = incomplete restore; "audit chain" = the data in the backup was edited, or the key provider differs. Treat an audit-chain failure on production data as an incident (BREACH_RUNBOOK).

## 4. Restore for real

1. Stop the app. Keep the damaged store files (`civic.identity.db`, `civic.issues.db`, `civic.survey.db`, `civic.audit.db`, and their `-wal`, `-shm`) aside for forensics.
2. Run the drill (`node dist/scripts/restore-drill.cjs`) first, to prove the chosen backup is good.
3. Decrypt the set with `restoreBackupSet({ file, key, destDir })` from `server/civic/backup.ts` (it writes `identity.db`, `issues.db`, `survey.db`, `audit.db` and refuses to overwrite, so use an empty directory), then move each file to its live path (`CIVIC_IDENTITY_DB` etc., or the names derived from `CIVIC_DB`). One store can be restored alone: `restoreBackup({ file, key, dest })` decrypts a single `.enc`. Or restore the pre-migrate copies (section 5). A backup taken BEFORE the store split is a single `civic-<ts>.db.enc`: decrypt it with `restoreBackup` to the `CIVIC_DB` path and start the app; it is imported into the four stores once.
4. Start the app and check `/readyz` is 200. Check the audit anchors still match (the verify job alarms otherwise). Record the incident and the data-loss window.

## 5. Migrations: drift and rollback

- Each store has its own `migrations` table and runner. Every applied migration stores `sha256(sql)` in it. At startup, if the SQL of an applied migration no longer matches, the server refuses to start with "civic migration drift". Cause: someone edited an already-applied migration. Fix: restore the original text and add a NEW migration for the change. `CIVIC_ALLOW_DRIFT=1` overrides it for an emergency start (it warns, and `/readyz` still reports the drift); remove it afterwards.
- Rows written before checksums existed are stamped on the first start after upgrading.
- Before pending migrations are applied to a non-empty file database, `<store dir>/backups/pre-migrate-<timestamp>.db` (identity) or `pre-migrate-<store>-<timestamp>.db` (issues, survey, audit) is written for each store that has pending migrations (newest 5 per store kept). It is plaintext SQLite, exactly as sensitive as the live file: keep the directory on the encrypted volume with the same permissions. Disable only with `CIVIC_PREMIGRATE_BACKUP=0`.
- Rollback of a bad deploy that ran a migration: stop the app, deploy the previous build, move the live DB aside, copy the latest `pre-migrate-*.db` of the affected store to that store's live path, start, check `/readyz`. Data written after the migration started is lost; if that matters, restore from the newest encrypted backup instead and replay what you can. Migrations are forward-only; there are no down scripts.

## 6. First-response checks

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

`npm run ops:alerts -- --url http://127.0.0.1:3000/metrics --wait 60` evaluates the rules in `server/shared/alerts.ts` against one server (exit 0 quiet, 1 firing, 2 metrics unreadable; set `METRICS_TOKEN` when the server requires it). Without `--wait`, counter rules look at totals since the server started. It only prints. Nothing delivers an alert to a person yet: that needs a monitoring system and a channel, which have not been chosen, and the thresholds are proposals. Metrics are per process, so run it against every server.

## 8. MySQL backup, point-in-time restore and drill

For the stores once they are on MySQL (today the app's civic stores are SQLite: sections 1 to 4). **Targets are a proposal the owner has not confirmed: lose less than 5 minutes of data, recover in under 1 hour.**

```
# env: MYSQL_BACKUP_URL, MYSQL_BACKUP_CONTAINER (when the tools are in a container), CIVIC_BACKUP_KEY
npm run backup:mysql -- backup  --databases <db>,<db>            # one encrypted dump per database + manifest; keeps 14 sets
npm run backup:mysql -- verify  --file <set>.manifest.json       # sha256 and authentication of every file
npm run backup:mysql -- restore --file <set>.manifest.json --database <db> --into <new db>
npm run backup:mysql -- pitr    --file <set>.manifest.json --database <db> --into <new db> --until 2026-12-05T10:15:00Z
npm run backup:mysql -- drill   --prefix drill_ --rows 100000    # synthetic data, timed, drops what it creates
```

- A restore always goes into a NEW database; point the app at it only after checking it. Key custody is as in section 2.
- Each dump is one consistent snapshot of its database (the stores have no cross-database joins). Recording the binary log position takes a global read lock for a moment at the start of each dump.
- `pitr` replays that database's changes from the binary log, up to but not including the given second. It needs `mysqlbinlog` where the other tools run. **It has never been run against a real server: the official MySQL container used here does not ship `mysqlbinlog`.** The drill says so and exits 3. A schema change that names the database inside its statement is not redirected to the new database.
- Point-in-time restore reads the binary logs ON the server. Losing the server's disk loses them. Meeting a 5 minute loss target after that needs the logs copied off the host continuously (`mysqlbinlog --read-from-remote-server --raw --stop-never`, or the managed service's own recovery): not built.
- Not in a dump: MySQL users and grants, server settings, uploaded files on disk, key material.
- Schedule `backup` at least daily from the host and keep `binlog_expire_logs_seconds` longer than the oldest backup you may roll forward. Alerting on a missed backup is not built.
- Measured on a developer laptop on 2026-12-05 with synthetic data (100,000 + 100,000 rows, 22 MB of dump): backup 0.5 s, restore 2.9 s, comparing every row 7.6 s. This says nothing about production size or hardware. Run the drill monthly on the real infrastructure and record the result.

## 9. Restore, as run on 2026-12-05 (SQLite stores)

The commands of sections 1 and 3 were run on a developer laptop against throwaway stores (`CIVIC_DB`, `CIVIC_BACKUP_DIR`, `CIVIC_AUDIT_ANCHOR_FILE` and `CIVIC_MEDIA_DIR` pointed at an empty scratch folder, the public dev backup key):

```
npm run backup          # four .enc files and one manifest written, rotated=0
npm run restore-drill   # restore-drill: OK ... stores=4 tables=14 auditChecked=0
```

The stores held a handful of rows, so this proves the commands work and says nothing about time at production size. The drill is not yet scheduled anywhere, and nobody has run it on the real host with the real key.

## 10. Failover

**Not rehearsed on real infrastructure. Nothing below has been run against a real host.** Today there is one app server and SQLite files on one volume, so failover means starting the same image on another host with the volume (or the newest backup set, section 4) and the same environment.

- App server lost, state intact: start the image elsewhere with the same volume and `CIVIC_*` settings, check `/readyz` (200 only when the database is reachable, no migration is pending or drifted and the audit chain is not alarming; `docs/DEPLOYMENT.md` section 11), move the proxy. With several servers (`docker-compose.replicas.yml`, not yet the live setup) the proxy skips a server that fails `/readyz` (`proxy_next_upstream`); replace it and do nothing else.
- Database server lost (once on MySQL): restore the newest set into a NEW database (section 8), check it, then point the `PP_DB_<STORE>_URL` settings at it (its certificate must name the host you use: the app refuses an IP address and refuses to start without TLS in production, `docs/backend/DB_SECURITY.md`) and restart one server at a time. Binary-log recovery (`pitr`) is untested and needs the logs off the lost host (section 8).
- Read replica lost: public issue lists read `CIVIC_ISSUES_READ_DB_URL` and fall back to the primary if the replica errors (docs/backend/READ_PERFORMANCE.md). Unset the variable to stop trying it. **Open decision for the owner:** a replica can show an issue for a short time after a moderator took it down; the detail page reads the primary, the list pages do not.
- Recovery targets (lose under 5 minutes, recover in under 1 hour) are proposals the owner has not confirmed.

## 11. Key rotation

- Backup key: section 2 (new key, fresh backup, drill with it, switch the secret, keep the old key until its last backup ages out).
- Phone hash, pseudonyms, session and other per-purpose keys: `docs/PROVIDERS.md` section "Rotation" lists what each costs and the online procedure (`rotate`, dry run of `rehashTable`, real run, `retire`). The `audit` purpose is not rotated. Tested in `tests/civic/hardening/rotation.test.ts`; never done on production data.
- Database passwords (one user per store, `npx tsx scripts/db-grants.ts` prints them): `ALTER USER u IDENTIFIED BY '<new>' RETAIN CURRENT PASSWORD`; set the new `PP_DB_<STORE>_PASSWORD` and restart servers one at a time (`docs/DEPLOYMENT.md` section 9 loop; `/readyz` 200 before the next); then `ALTER USER u DISCARD OLD PASSWORD`. Update `PP_MIGRATE_<NAME>_PASSWORD` of the migration job at the same time. The `RETAIN CURRENT PASSWORD` test is in `tests/backend/dbSecurity.test.ts` and needs `MYSQL_TEST_URL`. A leaked password: change it without `RETAIN`, end that user's sessions (`KILL`), redeploy, read the audit log for the window.
- Database certificate authority: put old and new authority in the `PP_DB_TLS_CA` file, restart servers one at a time, change the server certificate, later drop the old authority. Not tried.
- The audit key is never rotated (it would break verification of the chain).
- After any rotation: take a backup, run `npm run restore-drill`, record who and when in the access register.

## 12. Incident

Order: (1) look, (2) contain, (3) fix, (4) write it down.
1. Look: section 6 table, `/readyz` (the failing check is named in the body), `/metrics` from loopback (`pulse_audit_chain_alarm`, `pulse_job_last_ok`, 5xx share), JSON logs on stdout filtered by `reqId`.
2. Contain: a bad release is rolled back, not patched under pressure: put the previous image tag back one server at a time (`docs/DEPLOYMENT.md` section 9; the schema only ever gains columns, so the old image runs on it). A suspected breach, an `auditChain` alarm or an exposed key goes to `docs/BREACH_RUNBOOK.md` (its legal timelines are an unconfirmed draft); rotate the exposed secret first (section 11). A database that stopped answering: section 10. Capacity or overload: `docs/DEGRADED_MODE.md`.
3. Fix: a failed migration is not rolled back by MySQL; follow `docs/backend/MIGRATIONS.md`, fix the migration, run the job again. A restore is section 4 (or 8 on MySQL), always into a new database first.
4. Write down the time, what was seen, what was done and the data-loss window as you go; afterwards a blameless review with the owner.

Who is called, and the contact details, are not in this repository: the owner has not named an on-call person (open).
