# Audit store on MySQL (S-253)

**State: built and tested through the data layer. The running application still writes to the SQLite audit store unless the owner sets `PP_AUDIT_STORE=data` (see "Turning it on" below); that switch exists and is tested on SQLite only, it has not been run against a real MySQL.** The production callers of `audit()` have been moved to `auditAsync`; what is left of the synchronous form is listed under "What remains for the real cutover".

## Parts
| What | Where |
|---|---|
| Hash functions, shared by the old writer and the new one | `server/data/auditChain.ts` |
| Tables `audit_log`, `audit_anchors`, `audit_head` | `server/data/schema/audit.ts` |
| Append, verify, redact, adopt head, anchor ledger, public view | `server/data/repos/audit.ts` |
| Database users and grants | `server/data/grants.ts`, printed by `npx tsx scripts/audit-grants.ts <schema> [host]` |
| Tests (SQLite and MySQL 8.4) | `tests/backend/audit.repo.test.ts` |
| Throughput measurement | `scripts/audit-throughput.ts` |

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

Appends are serialised on the chain head, so more writers add waiting time rather than rate. Each MySQL append is several round trips (lock, insert, head update, commit); on this machine the network path through Docker is a large part of it. Before cutover, measure on the real database against the real audit write rate. If it is too low, the append can be reduced to fewer round trips (for example a stored procedure), without changing the chain.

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

## What remains for the real cutover
Not done, and not proven:
- Nothing has run against a real MySQL with this switch. The data layer is tested on MySQL 8.4 (`audit.repo.test.ts`); the start-up checks, jobs and anchor ledger were tested on SQLite.
- `server/civic/backup.ts` and `scripts/restore-drill.ts` still back up and verify the SQLite audit file (`verifyAuditChain`, which now throws once switched). After the switch the audit log must be backed up with the database (dump or snapshot of the audit schema), and the restore drill needs a MySQL form. Until then a backup manifest records a stale audit head.
- Other action stores (identity, issues, survey) are still on the SQLite bridge. `auditAsync` is safe inside their synchronous-handle transactions because the audit writer has its own handle (see its comment), but an audit append that awaits MySQL while an action transaction is open holds that SQLite handle. Measure on the real database (throughput section) and decide whether the action stores move first.
- The remaining callers of the synchronous form are the pre-split import (`legacy.ts`, runs once at start, before the switch) and `redactAuditFor` (SQLite fallback of the outbox, unused once switched). They stay as fallbacks until the SQLite store is retired.
- Counsel must confirm the separate-user design (Users, above) and the append rate must be measured on the production database.
- The runbook entries in `docs/backend/CUTOVER.md` for the switch and its rehearsals are the owner's to sign.
