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

## MySQL's slow query log under a local load (14 December 2026)

```
npx tsx scripts/read-perf-slowlog.ts
```

It starts its own MySQL 8.4 container (the log is turned on only there) and removes it, seeds 200,000 invented issues (one in twenty in the 4 villages of the demo geography, the rest in 4,000 invented ones), and runs the application's own read functions and me-too writes against the issues store, 8 callers for 60 s. `long_query_time` is 0, so the log holds every statement (about 500,000 lines). The report groups them by statement, with calls, times, rows examined and the plan, and ends by timing the three new indexes. The mix is a guess at public-heavy traffic; nothing has been measured in production.

### Indexes added: migration `issues_008_sweep_indexes`

| Statement that scanned a table | Index | Median of 7, without / with (ms) |
|---|---|---|
| sweep: confirmation windows that are due (`status = 'Resolved' AND confirm_deadline <= ?`); the deadline stays on closed reports, so a scan grows with every one | `issue_confirm_due (status, confirm_deadline)` | 118 / 0.81 |
| sweep: expired exact GPS points (an `UPDATE`, which on InnoDB also locks the rows it scans) | `issue_gps_expiry (gps_exact_until)` | 146 / 0.85 |
| officer metrics: one officer's latest rebuttals, once per officer | `officer_rebuttal_tag (officer_tag, at)` | 2.0 / 0.76 at 4,000 rebuttals (6.0 / 1.3 in an earlier run) |

On MySQL they are prefix indexes (the columns are `MEDIUMTEXT`), added by the upgrade in `server/data/schema/upgrades.ts`: a switched store needs `db:migrate`. SQLite's plans for the officer queue, the status filter, the merge candidates and the overdue sweep are unchanged by them without `ANALYZE`. Index build time and write cost were not measured.

### Slow, and not fixed by an index

| What the log showed | Why | What would fix it (not done) |
|---|---|---|
| public list with a text search: 1.1 s, 197,000 rows | `LIKE '%word%'` reads every visible issue | a full-text index or a search service; changes what matches, Telugu included |
| department metrics: `SELECT * FROM issue` for every visible issue, 1.3 s | the figures are computed in the application from all rows | aggregate in SQL or precompute |
| the two geography lookups (`admin_unit`, `village_constituency`): 510,000 calls of 0.13 ms, together the most database time | the place of each village is looked up one at a time, for every list row and for every village in the metrics | a batch lookup or a cache of the geography |
| moderation metrics: three scans of 200,000 rows, about 70 ms each | `moderation_reason IS NOT NULL` with a date | rare admin screen; leave |
| moderation metrics: `issue_appeal` and `moderation_action` scans, 5 to 30 ms | small tables, rare screen | leave; look again with real volume |

Not in the mix: the mandal, district and constituency filters are applied in the application, batch by batch, so a unit with few reports reads far down the whole list. The demo geography here is too dense to show it.

## Not measured

- **Real volume.** The MySQL plans above are for invented rows with an invented spread; take them again with real volume after the cutover.
- Writes of the five first indexes, and a disk-backed SQLite store. Concurrent load and the identity store's hot paths are in docs/backend/CAPACITY_MEASUREMENTS.md (S-274).
- No log from a running server: the logs in this document are from the scripts' own load on invented rows.

## Read-only database for public reads

`server/data/readonly.ts`, switched on by `CIVIC_ISSUES_READ_DB_URL` (`mysql://...` with a user that has SELECT only, or `sqlite:<file>` opened read-only). Used by the public issue list and feed only (`feedPage`, `pageIssues` in `server/civic/issues/public.ts`); unset, which is the default, they use the primary as before. The single issue page and everything about a person's own data always use the primary.

**No replica is provisioned and the switch is off by default.** It was rehearsed against a real local one on 14 December 2026 (below).

### The lag check (decision D8)

A replica more than 5 s behind, or stopped, is not read. While the URL is set, each server process writes the primary database's clock into the one row of `read_heartbeat` on the primary every second and reads the row back from the replica (`heartbeat` in `server/data/readonly.ts`). The replica holds everything committed before the time it shows, so public reads go to it only while that time is at most 5 s before the primary's time now; until the first check of a process has passed, and whenever checks fail or hang, they go to the primary. Both times are the primary's, so no other clock matters. It needs the table (migration `issues_007_read_heartbeat`; on a switched store run `db:migrate`) and no privilege beyond SELECT for the reader. `SHOW REPLICA STATUS` is not used: it needs a privilege, and `Seconds_Behind_Source` read far less than the real delay.

Costs and limits:

- One small write a second per server process on the primary, and in its binary log.
- During the read-only window of the cutover no beat is written, so the primary is read.
- If the primary is down, the replica stops being read within 5 s: nobody can then say how old it is.
- With the replica near the limit (under write load) reads move between the two servers from one second to the next. The feed cursor is safe (events are only missing for up to 5 s), but a page of the list and the next may come from servers a few seconds apart.

### The rehearsal

```
npx tsx scripts/read-perf-replica.ts
```

It starts two containers of its own from the local `mysql:8.4` image (GTID replication, default durability and 4 applier workers), seeds 20,000 invented issues, points the issues store at the primary and `CIVIC_ISSUES_READ_DB_URL` at the replica with a SELECT-only user, measures, and removes the containers (about 8 minutes). The server that answered a read is told by `@@server_id`. Both servers were on one laptop under Docker Desktop, so there is no network between them: the lag is a floor, and the write rates are what this disk does.

"Oldest missing" is the most important number: a marker row is committed every 100 ms, and for every read answered by the replica it is the age of the oldest committed marker the answer did not have. It must stay under 5 s.

| Condition (14 December 2026, one run) | Reads answered by the replica | Oldest missing from a replica read | Takedown gone from the public list | Takedown applied on the replica |
|---|---|---|---|---|
| idle (row visible on the replica p50 12 ms, max 20 ms) | 88 of 88 | under 1 ms | p50 13 ms, max 103 ms (50) | |
| 50 writes/s, after 30 s | 269 of 269 | 0 | 29 ms | 26 ms |
| 100 writes/s | 248 of 248 | 0 | 28 ms | 27 ms |
| 250 writes/s | 90 of 223 | 4.0 s | 4 ms (primary) | 15 s |
| 500 offered, 419 written | 46 of 224 | 3.9 s | 2 ms (primary) | 59 s |
| unpaced, 347 written | 40 of 212 | 4.3 s | 5 ms (primary) | 113 s |
| replica SQL thread stopped | 36 of 97, then none | 4.4 s | 4.5 s | not while stopped |
| replica IO thread stopped | 39 of 96, then none | 4.8 s | 4.9 s | not while stopped |

Without the check (the rehearsal of 13 December) a takedown stayed listed for 22 to 45 s from 250 writes a second, and for as long as replication was stopped. After a restart of the stopped thread the replica was read again within 1.4 s. One UPDATE of all 20,000 rows left the replica 0.4 s behind. `Seconds_Behind_Source` at the takedown read 11 to 20 while the takedown took 15 to 113 s.

### When the replica fails

Time for one `listIssues` request (which also resolves each row's place: a normal one takes about 150 ms here).

| Replica | Result |
|---|---|
| container stopped | all 10 requests answered by the primary, worst 163 ms; read again within about 5 s of answering again |
| container paused (holds connections, answers nothing) | the first request takes 2.2 s (`CIVIC_ISSUES_READ_TIMEOUT_MS`, default 2000), the next ones 0.16 s; all answered. Without that deadline (13 December, before it existed) requests hung for over 45 s |

A read that fails or misses the deadline goes to the primary, and the replica is then left alone for 10 s, then tried by one request at a time.

### Before a replica is used (owner and operator)

- The application checks the lag itself; still alert on `Replica_IO_Running`, `Replica_SQL_Running` and the lag, because a replica that is never read is only visible as the warning "read-only database is behind or does not answer" in the log.
- A takedown may show in the list for up to 5 s from the replica, on top of the 60 s for which browsers and proxies may cache the list. The single issue page reads the primary.
- Measure again on the real servers: network delay, their disks and their write rate.
- Not measured: more than one replica or more than one app server, semi-synchronous replication, a route-level HTTP request (the script calls `listIssues`, which the route calls), a network partition that drops packets (the deadline covers it; the paused container is the closest rehearsal).

The tests are `tests/backend/readonly.test.ts` (SQLite, with a second file standing for a lagging replica) and `tests/backend/readonlyMysql.test.ts` (E2E-436).
