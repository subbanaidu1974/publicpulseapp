# Audit store on MySQL (S-253)

**State: built and tested through the data layer. The running application still writes to the SQLite audit store unless the owner sets `PP_AUDIT_STORE=data` (see "Turning it on" below); that switch has been run against a local MySQL 8.4 in tests (below), never with real data.** The production callers of `audit()` have been moved to `auditAsync`; what is left of the synchronous form is listed under "What remains for the real cutover".

## Parts
| What | Where |
|---|---|
| Hash functions, shared by the old writer and the new one | `server/data/auditChain.ts` |
| Tables `audit_log`, `audit_anchors`, `audit_head` | `server/data/schema/audit.ts` |
| Append, verify, redact, adopt head, anchor ledger, public view | `server/data/repos/audit.ts` |
| Database users and grants | `server/data/grants.ts`, printed by `npx tsx scripts/audit-grants.ts <schema> [host]` |
| Tests (SQLite and MySQL 8.4) | `tests/backend/audit.repo.test.ts` |
| Throughput measurement | `scripts/audit-throughput.ts` |
| Backup and restore drill (MySQL) | `server/data/auditDrill.ts`, `scripts/audit-restore-drill.ts`, `tests/backend/auditDrill.repo.test.ts` |
| Guard against starting with the switch unset after cutover | `server/data/auditCutoverGuard.ts`, wired in `server.ts`, `tests/backend/auditCutoverGuard.test.ts` |
| Scan of backups that still hold erased people | `server/data/auditBackupScan.ts`, `scripts/audit-backup-scan.ts`, `tests/backend/auditBackupScan.test.ts` |

## Users
| User | May | May not |
|---|---|---|
| application | `INSERT`, `SELECT` on `audit_log`; read and move the head; add and acknowledge anchors | change or delete any log row, alter or drop tables |
| redactor (erasure only) | the above reads and inserts, plus `UPDATE` of `actor`, `object`, `meta`, `redacted` | change `ts`, `action`, digests or hashes; delete |
| verifier | `SELECT` | write anything |

Redaction changes exactly what `redactAuditFor` changes today and records an `audit.redact` entry in the same transaction. This separate-user design needs counsel to confirm it.

What the grants do not stop: the application user must be able to update `audit_head`. Moving it back cannot rewrite a row (the next append collides on the sequence number) and `verify` reports the mismatch. A database administrator can still rewrite everything; the external anchor is what detects that, as before.

## Moving an existing log (cutover)
1. Stop writes. Run the audit migrations on the empty target.
2. Copy `audit_log` and `audit_anchors` with `copyTables`, and compare with `verifyTables`.
3. Call `AuditStore.adoptHead()`. It verifies the copied chain and sets the head; it refuses a broken or shortened chain.
4. Run `verify()` with the external anchors.

## Append throughput: a laptop measurement
2026-12-05, one developer laptop (Intel Core Ultra 9 275HX, Windows 11, Node 26.13.1), MySQL 8.4.13 in a local Docker container shared with other work at the time, 2000 appends per line. It says nothing about production hardware, and a second run would give different numbers.

| Target | Writers | Appends per second | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|---|
| SQLite file (WAL) | 1 | 567 | 0.9 | 1.5 | 2.5 |
| SQLite file (WAL) | 16 | 610 | 15.3 | 21.3 | 479.0 |
| MySQL, pool of 4 | 1 | 100 | 7.7 | 12.8 | 37.5 |
| MySQL, pool of 4 | 16 | 153 | 98.1 | 140.6 | 222.2 |

Appends are serialised on the chain head, so more writers add waiting time rather than rate. Each MySQL append is several round trips (lock, insert, head update, commit); on this machine the network path through Docker is a large part of it. Test-box run of 2026-12-11 (same laptop, 1000 appends per line, `--writers 1,4,16`; Docker Desktop had just been restarted and the MySQL container was shared, so the load was uncontrolled; SQLite file WAL: 1 writer 400/s (p50 2.1 ms, p95 3.4), 4 writers 400/s (p50 9.9, p95 11.9), 16 writers 360/s (p50 38.4, p95 47.4, p99 335); MySQL 8.4.13, pool of 4: 1 writer 52/s (p50 17.9, p95 31.3, p99 40.9), 4 writers 61/s (p50 63.5, p95 93.0), 16 writers 59/s (p50 263, p95 354, p99 466)). The MySQL rate is about half of the 2026-12-05 table (100 and 153/s) on the same code and machine, which shows how little one laptop run means: do not quote either as capacity. The script now takes `--writers`, `--label` and `--json`, so a run on the real box leaves a labelled file.

Rerun of 2026-12-14 (developer laptop, Intel Core Ultra 9 275HX, 31 GiB, Windows 11, Node 26.13.1; MySQL 8.4.13 in a Docker container shared with other test runs, machine busy; 1000 appends per line). Two runs minutes apart, MySQL with a pool of 4, appends per second and p99: 1 writer 22/s (834 ms) then 69/s (27 ms); 4 writers 59/s (132 ms) then 73/s (119 ms); 16 writers 16/s (50 s) then 70/s (309 ms). The stalls of the first run were not investigated and did not recur in the second; a 50 s p99 is the length of InnoDB's default lock wait, so watch for it on the real box. SQLite file (WAL) in the first run: 267/s, 295/s, 343/s. These are not capacity figures.

Before cutover, measure on the real database against the real audit write rate. If it is too low, the append can be reduced to fewer round trips (for example a stored procedure), without changing the chain.

## Turning it on (S-253, S-256)
Off by default. Nothing in the running application changes unless `PP_AUDIT_STORE` is set. Code: `server/civic/core/auditSwitch.ts`, called first in `startServer()` in `server.ts`. Tests: `tests/civic/audit.switch.test.ts` (SQLite engine).

| `PP_AUDIT_STORE` | Effect |
|---|---|
| unset, empty, `sqlite` | today's behaviour; no statement is run against any other database |
| `data` | entries go to the MySQL database named by `PP_DB_AUDIT_URL` (with `PP_DB_AUDIT_PASSWORD`, `PP_DB_TLS_CA`; see `server/data/secrets.ts`) through `AuditStore`; erasure redaction runs on a second handle built from `PP_DB_AUDIT_REDACT_URL` (and `PP_DB_AUDIT_REDACT_PASSWORD`), the `pp_audit_redact` user; the synchronous `audit()` then throws |
| anything else | the server refuses to start |

What the owner does, in this order:
1. Create the audit schema and the three database users (`npx tsx scripts/audit-grants.ts <schema> [host]`) and run the audit migrations as the migrator user. The application user cannot create tables, so the switch never migrates.
2. Switch the application to the read-only window, copy the SQLite audit log with `npm run cutover` (plan, copy, verify), and call `AuditStore.adoptHead()` as the cutover tool's `finish` step does. Compare the head with the external anchor.
3. Set `PP_AUDIT_STORE=data`, `PP_DB_AUDIT_URL` and its password, `PP_DB_AUDIT_REDACT_URL` and its password (the redaction user, never the application user), and restart. A server that is up and answers `/readyz` has passed the checks below.

At start-up with `data` the server refuses (exit 1, message names the fix, nothing is written) unless all of these hold: both URLs are `mysql://` URLs, name different database users, and both connect; the database answers; `audit_head` has its row; the row at `audit_head.seq` has the head hash and no row lies beyond it; the last entry of the SQLite store (seq, hash) is in the target at the same seq with the same hash; an empty log's head holds the genesis hash; and the redaction user can read `audit_head` and update `audit_log` (a no-op `UPDATE ... WHERE seq = 0` that changes no row but needs the privilege). Without that user every erasure would fail on the missing `UPDATE` grant and be retried forever, so the server does not start without it. A handle the switch opened is closed on every refusal. A target that is behind the SQLite store (no copy, or entries written to SQLite after the copy) would leave a gap; a target with another history would fork the chain; both are refused. A target that is ahead is the normal state after a restart, because the SQLite store stays frozen at the cutover head. The check is one row, not a re-verification; run `AuditStore.verify()` (or the hourly `verifyAuditChain` job, which uses it once switched) for that.

Erasure after the switch (`redactCurrentAudit`): `AuditStore.redactFor` runs on the redaction handle (the application user has `SELECT`/`INSERT` only) and writes the `audit.redact` entry in the live log. The same step then blanks the person in the FROZEN SQLite audit log (and so in later backups of it): actor, object and meta become `[redacted]`/`{}` and `redacted` becomes `2`. No entry is appended to the frozen file (that would fork it from the live chain, and the next start would refuse); the record of a `2` row is the live log's `audit.redact` entry for the same seq, and a row is blanked only after the live copy of that seq is confirmed redacted, otherwise the step throws and the erasure outbox keeps the row for the retry job. The hashes cover only the digests, so the frozen chain still verifies: `verifyAuditChain()` and `AuditStore.verifyWithoutHead()` accept `redacted = 2` and check nothing of the cleared columns, while the live log's verifier does not accept a `2`. Limit: on a file viewed alone a `2` cannot be told from one set by someone with write access to it, who could also blank that row's text; compare the frozen file with the live log (hash at each seq) when that matters. Frozen backups taken before an erasure still hold the person; that is the backup retention question for the owner and counsel.

What follows the switch inside the process: `auditAsync`, the erasure outbox (`redactFor`), the head, public entries, hash lookups, action counts and the integrity dashboard read, the HTTP witness anchor ledger (`audit_anchors`), `anchorAuditHeadAsync` and `verifyAuditChainAsync` (head-checked, paged) all use the new database. The hourly jobs pick the async forms. After the switch `/readyz` also checks the audit database (`auditDataStore`, reads the head row); the existing `auditStore` check then only covers the frozen file. The anchor job records the pending anchor in the database ledger first and FAILS (job status, `pulse_job_last_ok`) when that insert fails, so a lost anchor never looks like a success; a failed delivery to the witness is not an error of the job and is retried from the ledger. The synchronous `audit()`, `verifyAuditChain()`, `anchorAuditHead()`, `HttpWitnessAnchorSink.list()` and `pendingCount()` throw rather than answer from the frozen SQLite store.

Going back: unset `PP_AUDIT_STORE` only before the first entry was written to the new database. After that the SQLite store is behind, the two histories differ, and switching back without copying the log back would fork it; the check above refuses the next `data` start in that state, but nothing stops a start with the setting unset. Treat the switch as one way, and rehearse it (CUTOVER.md) before the real run.

**The one-way rule is now enforced (S-253).** After the first successful start with `PP_AUDIT_STORE=data` the server writes a marker file (`data/audit-cutover.json`, or `PP_AUDIT_CUTOVER_MARKER`; time and head only). While it exists, a start with the setting unset or `sqlite` exits before serving, with a message that names the file. A second signal needs no marker: with `PP_DB_AUDIT_URL` set, a start with the switch off is refused when that database holds more entries than the frozen SQLite store (an unreachable database does not block; the marker is the main signal). The guard runs in `startServer()` before `enableAuditStore()`; a start with `data` is never refused by it. A deliberate rollback is the owner's decision: restore the SQLite audit log from a backup taken before the cutover (accepting that later entries are lost from it) and only then delete the marker. Nothing deletes it automatically. Known gap: if both the marker file and the volume it lives on are lost, only the second signal remains, and it needs `PP_DB_AUDIT_URL` to stay set.

## Backup and restore drill (S-253)
`npx tsx scripts/audit-restore-drill.ts [--entries 2000] [--json out.json]` with `MYSQL_BACKUP_URL` (and `MYSQL_BACKUP_CONTAINER` to use the tools inside a container). On synthetic entries in throw-away databases it: appends entries and one erasure, acknowledges an anchor, takes an encrypted logical dump with the same tools and file format as every other MySQL store (`server/shared/mysqlBackup.ts`), checks that a dump with one flipped byte is refused, restores into a new database, and then checks what a chain needs: the restored head equals the source head; the chain verifies end to end with its anchors; the three audit tables have identical content digests; the erased rows are still blank; the next append continues from the restored head (seq + 1, `prev_hash` = old head) and the extended chain verifies. It drops what it created. Exit 0 passed. The test is `tests/backend/auditDrill.repo.test.ts` (needs `MYSQL_TEST_URL` and `MYSQL_TEST_CONTAINER`). Test box, 2026-12-11 (laptop, MySQL 8.4 in Docker, 1000 entries, 485 KB plain dump): backup 0.3 s, restore 1.5 s, verify 20 ms, table comparison 0.3 s; recovery (restore, verify, compare) 1.8 s. These say nothing about production size or hardware. Not covered: point-in-time restore of the audit schema (the generic drill, `scripts/mysql-backup.ts drill`, covers the mechanism), restoring with the real redactor and verifier users, and a drill against the production dump key.

A restore brings back whatever the backup held. A dump taken before an erasure holds the person again; restoring it must be followed by re-running the erasure for every `audit.redact` entry newer than the backup, or by a point-in-time restore. The live log's `audit.redact` entries list the seq numbers.

## Backups that hold erased people (S-253)
`npx tsx scripts/audit-backup-scan.ts [--dir data/backups]` (needs `PP_DB_AUDIT_URL` and the backup key) reads which rows the live log has erased and lists, per backup set of the frozen SQLite audit file, how many of them it still holds in clear. It prints seq numbers and counts only, deletes nothing, exits 4 when a backup is exposed. The same check works on a restored MySQL dump (`exposedRows`). What to do with an exposed backup (expire it earlier than the retention period, or keep it and re-apply the erasure after any restore) is the retention decision of the owner and counsel; the tool only makes the list.

## What remains for the real cutover
Not done, and not proven:
- **Run against a local MySQL 8.4 (2026-12-14):** the civic and api test suites run with the audit writer on a MySQL audit database (`npm run test:mysql:app`, root user; MYSQL_SUITES.md), and the Playwright suite starts the server with `PP_AUDIT_STORE=data` under the two users and grants of `server/data/grants.ts` (`scripts/e2e-mysql-server.ts`), which passes the start-up checks. `tests/civic/audit.switch.test.ts`, the test of the start-up refusals, still runs on SQLite only. No run has used a production-like server or real data. The first runs found that break-glass key recovery still wrote with the synchronous `audit()`, so every step of it failed after the switch; it now uses `auditAsync`, one decision at a time within a process.
- **Wired (S-253, 2026-12-11):** `npm run backup` (`scripts/backup.ts`) now checks `PP_AUDIT_STORE` (`server/data/auditBackupPlan.ts`). After the switch the manifest of the SQLite set carries `auditStore: "moved"` (its audit file is FROZEN and its `auditHead` is stale on purpose), and the script also dumps the live audit database named by `PP_DB_AUDIT_URL` with the MySQL tools into `MYSQL_BACKUP_DIR` (default `data/backups/mysql`), using `MYSQL_BACKUP_URL` and optional `MYSQL_BACKUP_CONTAINER`. If it cannot (no `MYSQL_BACKUP_URL`, or no usable audit URL) the civic set is still written but the script exits 3 and says the live log was NOT backed up; `--civic-only` skips the dump on purpose. `npm run restore-drill` still passes on a moved set (the frozen chain verifies on its own) and prints a note that the live log is in the MySQL dump. Run against the test MySQL 8.4 on 2026-12-11: the dump was written and `backup:mysql verify` accepted it. Still not wired: a scheduler (the host's cron or timer calls `npm run backup`, as before), the MySQL dump is not part of `restore-drill` (use `scripts/audit-restore-drill.ts` and `backup:mysql verify`), and nothing ties the two manifests together except their timestamps.
- Other action stores (identity, issues, survey) are still on the SQLite bridge. `auditAsync` is safe inside their synchronous-handle transactions because the audit writer has its own handle (see its comment), but an audit append that awaits MySQL while an action transaction is open holds that SQLite handle. Measure on the real database (throughput section) and decide whether the action stores move first.
- The remaining callers of the synchronous form are the pre-split import (`legacy.ts`, runs once at start, before the switch) and `redactAuditFor` (SQLite fallback of the outbox, unused once switched). They stay as fallbacks until the SQLite store is retired.
- Counsel must confirm the separate-user design (Users, above), the retention of frozen-file and MySQL backups that predate an erasure, and the append rate must be measured on the production database (`scripts/audit-throughput.ts --label "<the hardware>" --json out.json` is the harness; run it there).
- Sign-offs that code cannot give: the owner's go for the cutover and its rehearsal; counsel's confirmation of the redaction user and of backup retention; the owner's decision on the audit append rate and on the RPO and RTO of the audit schema (the proposed targets in `server/shared/mysqlDrill.ts` are unconfirmed); the owner's key custody for `CIVIC_BACKUP_KEY`.
- The runbook entries in `docs/backend/CUTOVER.md` for the switch and its rehearsals are the owner's to sign.
