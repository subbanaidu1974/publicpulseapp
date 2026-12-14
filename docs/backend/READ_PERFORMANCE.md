# Read performance of the issues store (S-268)

What this is: the public and queue reads of the issues store that scanned a whole table, the indexes added for them, and the numbers before and after. What it is not: a measurement of production. Every number below is a **laptop number** from invented rows, from `npm run perf:reads` (`scripts/read-perf.ts`): SQLite in memory, and since S-268's second pass MySQL 8.4 in a local container (`npm run perf:reads -- --mysql`). No real data was involved and nothing here has run under real traffic. No read replica is provisioned; one was rehearsed on one machine (the last section).

## How the reads were found

`scripts/read-perf.ts` fills an in-memory issues store (real migrations) with 200,000 invented issues, about three events each, one appeal in twenty and one rebuttal in fifty, 4,000 villages. It then runs the hot reads through `observeDb` (the slow query log of S-267, threshold 5 ms) and prints the statements the log would show, each read's query plan, and the median of seven runs. The statements the log showed at 5 ms, literals masked:

- the public list (`SELECT i.id, i.category, ... FROM issue i WHERE i.moderation = ? AND i.channel <> ? ... ORDER BY i.created_at DESC, i.id DESC LIMIT 500`),
- the timeline of one issue (`SELECT type, status, at FROM issue_event WHERE issue_id = ? ORDER BY seq`),
- the moderation queue (the listing with a correlated `SELECT ... FROM issue_appeal a WHERE a.issue_id = i.id AND a.status = ?` for every row),
- the officer queue (`SELECT * FROM issue WHERE moderation = ? AND status IN (...) ORDER BY sla_due, id LIMIT ? OFFSET ?`).

The query plans for those four were `SCAN` of the whole table, with a temporary sort for three of them.

## Indexes added (`server/civic/issues/readIndexes.ts`, migration `issues_005_read_indexes`)

| Index | Serves |
|---|---|
| `issue_moderation (moderation, created_at, id)` | public list newest first and its cursor; moderation queue |
| `issue_village_created (village_lgd, created_at, id)` | public list of one village, newest first |
| `issue_due (moderation, sla_due, id)` | officer queue |
| `issue_event_issue (issue_id, seq)` | timeline on the issue page |
| `issue_appeal_issue (issue_id, status, at)` | appeals of one issue; the pending appeal the moderation queue reads per row |

All are plain `CREATE INDEX IF NOT EXISTS` (expand only; nothing is dropped or renamed), so the migration is safe to run twice. They add write cost: each new issue, event or appeal writes one to three more index entries. This was not measured; the issues store has far more reads than writes.

Measured and left out: an index on `created_at` alone (the planner did not use it once `issue_moderation` existed). The one on `officer_rebuttal` was added later (below).

## Numbers (median of 7 runs, milliseconds, 200,000 issues, SQLite in memory, one laptop)

| Read | Before | After | After `ANALYZE` |
|---|---|---|---|
| public list, newest first | 318 | 1.6 | 1.6 |
| public list, a later page | 158 | 8.7 | 8.3 |
| public list, one village | 0.09 | 0.08 | 0.07 |
| issue timeline | 32 | 0.03 | 0.02 |
| appeals of one issue | 0.45 | 0.03 | 0.02 |
| moderation queue (held) | 92 | 0.38 | 0.30 |
| officer queue | 35 | 0.15 | 0.16 |
| public feed after the newest events | 0.28 | 0.24 | 0.25 |

Another run of the same script differs by a few per cent; the order of magnitude is what the numbers show. "Before" is the store with the five indexes dropped, so it is the store as it was.

**A regression the first attempt caused, and the fix.** With `issue_moderation` alone and no statistics, SQLite chose it for the one-village list too, and that read went from 0.1 ms to 46 ms (it recovered after `ANALYZE`). The application does not run `ANALYZE`. `issue_village_created` gives the planner a better index for that read without statistics: after it, the village list is 0.08 ms with and without `ANALYZE`. A change to any of these queries should be run through the script again.

## MySQL 8.4: plans and timings (laptop numbers)

`npm run perf:reads -- --mysql` (needs `MYSQL_TEST_URL`) makes a database `pp_w4_perf_<random>` with the generated MySQL baseline, loads the same 200,000 invented issues, measures, and drops the database. Server: MySQL 8.4.13 in a local container on one Windows laptop, with default settings, while other test runs were using the same server and machine. Treat single milliseconds as noise.

The indexes are in the baseline (`issues.mysql.sql`: the indexed text columns become `VARCHAR(190)`; three of them at 4 bytes a character are 2,280 bytes, under InnoDB's 3,072-byte limit). "Before" is the same database with the five dropped and statistics refreshed.

### EXPLAIN (traditional format: access type, key, estimated rows, extra)

| Read | Without the five indexes | With them | Index used |
|---|---|---|---|
| public list, newest first | `ALL`, no key, 203,313 rows, filesort | `ref`, 92,186 rows, backward index scan | `issue_moderation` |
| public list, a later page | `ALL`, no key, 184,372 rows, filesort | `range`, 92,187 rows, index condition, backward index scan | `issue_moderation` |
| public list, one village | `ref` on the older `issue_village`, 50 rows, filesort | `ref`, 50 rows, backward index scan | `issue_village_created` |
| issue timeline | `index` on `PRIMARY`, 595,200 rows | `ref`, 3 rows | `issue_event_issue` |
| appeals of one issue | `ALL`, no key, 9,755 rows, filesort | `ref`, 1 row, filesort | `issue_appeal_issue` |
| moderation queue (held) | `ALL`, 184,372 rows, filesort, and three `ALL` of `issue_appeal` per row | `ref`, 2,000 rows; the three appeal lookups `ref`, 1 row | `issue_moderation`, `issue_appeal_issue` |
| officer queue | `ALL`, no key, 184,372 rows, filesort | `ref`, 92,186 rows, no filesort | `issue_due` |
| officer rebuttals of one issue | `ALL`, no key, 3,971 rows, filesort | the same (this run was before its index, below) | none |
| public feed after the newest events | `range` on `PRIMARY`, 100 rows | the same | not one of the five |

MySQL uses each of the five. The estimated row counts of the list and queue reads are the size of the matching range; the reads stop at their `LIMIT`.

### Timings (median of 7 runs, milliseconds, 200,000 issues, two runs: first / second)

| Read | Before | After | After `ANALYZE TABLE` |
|---|---|---|---|
| public list, newest first | 1350 / 803 | 5.5 / 4.6 | 8.6 / 4.0 |
| public list, a later page | 390 / 277 | 5.2 / 4.8 | 4.9 / 3.7 |
| public list, one village | 1.6 / 1.5 | 1.6 / 1.4 | 2.2 / 1.1 |
| issue timeline | 536 / 302 | 1.0 / 1.0 | 1.9 / 1.2 |
| appeals of one issue | 5.4 / 3.6 | 1.1 / 0.9 | 1.2 / 0.9 |
| moderation queue (held) | 480 / 510 | 2.6 / 1.8 | 2.2 / 1.6 |
| officer queue | 272 / 190 | 1.6 / 1.3 | 1.6 / 1.2 |
| officer rebuttals of one issue | 3.1 / 2.8 | 2.8 / 2.4 | 3.6 / 2.1 |
| public feed after the newest events | 2.2 / 3.6 | 1.9 / 1.4 | 2.4 / 1.2 |

The one-village regression seen on SQLite (below the SQLite table) did not appear on MySQL.

## Officer rebuttals by issue (13 December 2026, measured on MySQL and added)

The issue page reads the rebuttals of one issue, and `insertRebuttal` looks for a rebuttal with the same time before it writes. Both scanned `officer_rebuttal`. The cost grows with the table, so it was measured at two sizes: 4,000 rebuttals (one issue in 50) and 100,000 (`--rebuttal-every=2`).

```
MYSQL_TEST_URL=mysql://root:<password>@127.0.0.1:3307 MEASURE_DB_PREFIX=pp_measure_ npx tsx scripts/read-perf.ts --mysql 200000 --rebuttal-every=2
npx tsx scripts/read-perf.ts 200000 --rebuttal-every=2
```

| Median of 7, ms | MySQL 4,000: without / with | MySQL 100,000: without / with | SQLite 100,000: without / with |
|---|---|---|---|
| rebuttals of one issue | 1.8 / 0.51 | 26.5 / 0.80 | 4.5 / 0.02 |
| time-tie check on insert | 2.0 / 0.35 | 23.8 / 0.81 | 4.5 / 0.01 |

At 100,000 rows both reads are far over the 5 ms slow-query threshold, so the index was added: migration `issues_006_rebuttal_index` (`(issue_id, at)`), and on MySQL the upgrade entry in `server/data/schema/upgrades.ts` (`(issue_id(190), at(32))`, a prefix index, because both columns are `MEDIUMTEXT` in the frozen baseline; a release with it needs `db:migrate` on a switched store). Building it on 100,000 rows took 0.6 s on MySQL. Write cost on MySQL, 2,000 inserts in one transaction: 58 ms without and 254 ms with at 100,000 rows (about 0.1 ms per rebuttal; officers write few), and noise at 4,000.

## Not measured

- **Real volume.** The MySQL plans above are for invented rows with an invented spread; take them again with real volume after the cutover.
- Writes of the five first indexes, and a disk-backed SQLite store. Concurrent load and the identity store's hot paths are in docs/backend/CAPACITY_MEASUREMENTS.md (S-274).
- The slow query log wrapper (S-267) is not yet on the integrated `Db` handles, so there is no log from a running server to read: the log in this document is the script's own.

## Read-only database for public reads

`server/data/readonly.ts`, switched on by `CIVIC_ISSUES_READ_DB_URL` (`mysql://...` with a user that has SELECT only, or `sqlite:<file>` opened read-only). Used by the public issue list and feed only (`feedPage`, `pageIssues` in `server/civic/issues/public.ts`); unset, which is the default, they use the primary as before. The single issue page and everything about a person's own data always use the primary.

**No replica is provisioned.** The switch was rehearsed against a real one on 13 December 2026:

```
npx tsx scripts/read-perf-replica.ts
```

It starts two containers of its own from the local `mysql:8.4` image (GTID replication, default durability and 4 applier workers), seeds 20,000 invented issues, points the issues store at the primary and `CIVIC_ISSUES_READ_DB_URL` at the replica with a SELECT-only user, measures, and removes the containers (about 7 minutes). Both servers were on one laptop under Docker Desktop, so there is no network between them: the lag below is a floor, and the write rates are what this disk does, not what a server does.

### Lag and takedown visibility

"Takedown visibility" is the time from the commit of a takedown on the primary until the public list query, on the replica, no longer returns the issue. Milliseconds; two runs.

| | run 1 | run 2 |
|---|---|---|
| idle: row visible on the replica, p50 / p95 / max (200) | 30 / 61 / 367 | 23 / 40 / 59 |
| idle: takedown gone, p50 / p95 / max (50) | 29 / 64 / 107 | 24 / 38 / 43 |
| one UPDATE of all 20,000 rows: replica behind by | 415 | 453 |

Under one-row writes from 16 writers, one takedown after 30 s of load:

| Writes per second (offered) | takedown gone, run 1 | run 2 | `Seconds_Behind_Source` at the takedown |
|---|---|---|---|
| 50 | 30 ms | 39 ms | 0 to 1 |
| 100 | 78 ms | 30 ms | 0 |
| 250 | 22 s | 27 s | 13 to 16 |
| 500 (reached 338 to 364) | 40 s | 42 s | 18 to 19 |
| unpaced (323 to 368) | 37 s | 45 s | 16 to 19 |

Up to 100 writes a second the replica keeps up. From 250 the applier cannot keep pace and the backlog grows for as long as the load lasts: a takedown then stays in the public list for tens of seconds, and longer under a longer burst. `Seconds_Behind_Source` reads lower than the delay a takedown really sees.

### When the replica fails

Time for one `listIssues` request (which also resolves each row's place, so a normal one takes 150 to 240 ms here in run 2).

| Replica | Result |
|---|---|
| container stopped | every request answered by the primary, p50 178 ms, worst 316 ms; after a restart it is used again |
| container paused (holds connections, answers nothing) | **before the fix:** requests hung; 45 s with no answer (the script's limit). **After:** the first request takes 2.2 s, the next ones 0.18 s; all 10 answered |
| replication stopped, server still answering | **the taken-down issue stays in the public list, for as long as replication is stopped**; no error, no fallback; `Seconds_Behind_Source` is NULL. The single issue page (primary) already answers 404. It left the list 32 to 45 ms after replication was restarted |

**The fix the rehearsal led to:** a read the replica has not answered within `CIVIC_ISSUES_READ_TIMEOUT_MS` (default 2000) goes to the primary, and after any failure the replica is left alone for 10 s, then tried by one request at a time.

### Before a replica is used (owner and operator)

- **Lag is not checked by the application.** Alert on `Replica_IO_Running`, `Replica_SQL_Running` and the lag (better a heartbeat row than `Seconds_Behind_Source`), and unset the URL when a replica is behind or stopped. The list is already cached by browsers and proxies for 60 seconds; whether a longer delay for a takedown is acceptable is the owner's decision. Default stays off.
- Measure again on the real servers: network delay, their disks and their write rate.
- Not measured: more than one replica, semi-synchronous replication, a route-level HTTP request (the script calls `listIssues`, which the route calls), a network partition that drops packets (the deadline covers it; the paused container is the closest rehearsal).

The SQLite and single-server tests stay in `tests/backend/readonly.test.ts` and `tests/backend/readonlyMysql.test.ts` (E2E-436).
