# Capacity and tuning measurements (S-274)

**Laptop evidence only.** Intel Core Ultra 9 275HX (24 threads), Windows 11, Node 26.13.1, MySQL 8.4.13 in a local container with a 128 MiB buffer pool, over loopback, one run on 6 December 2026 (the pool test ran twice). Absolute numbers will differ on a server; the ratios and the query plans are what carries over. All rows are generated junk in throwaway databases; no election or citizen data is involved. Re-run with:

```
MEASURE_MYSQL_URL=mysql://<user>:<password>@127.0.0.1:<port> npx tsx scripts/measure-capacity.ts [explain,pool,ids]
```

Rule followed: something changes only where the number supports it. What changed is named where it was measured (the response index in section 1; four indexes and the public list batch in section 4); everything else is recorded as "no change".

## 1. EXPLAIN of the hottest survey and history queries

Volume: 200 surveys, 200,000 app responses, 200,000 spent tokens, 2,000 broadcast polls, 200,000 poll answers; history: 422,037 result rows (the real 20,097 rows copied 20 times under made-up state codes).

| Query | Plan before | Plan after | Before (p50) | After (p50) |
|---|---|---|---|---|
| responses of one survey, count (MySQL) | full table scan, 195k rows | index on survey id, 1.2k rows | 76 ms | 3.3 ms |
| responses of one survey, figures (MySQL) | full scan | index | 86 ms | 5.1 ms |
| admin response counts for 200 surveys (MySQL) | one full scan per survey | one index lookup per survey | 12.2 s | 0.63 s |
| same three on SQLite | `SCAN survey_response` | `SEARCH ... USING INDEX` | 142 ms, 155 ms, 26.7 s | 0.03 ms (covering), 16 ms, 29.7 ms |

All other queries already use a key and stay under 2 ms on MySQL and under 1 ms on SQLite: spent-token lookup and budget read (primary key), surveys due to close and open polls (`idx_surveys_status`, `idx_bpoll_polls_status`), poll answer count (primary key, covering), and on history the seat results (`idx_results_seat`, 0.6 ms), party seats over time (`idx_results_party`, 2.4 ms on 422k rows), elections list and office holders (tiny tables, scanned), latest revision per dataset (1 ms). The list of the 100 newest polls sorts the whole poll table (`Using filesort`, 1.7 ms at 2,000 polls); polls are few, so no index was added.

**Change made.** The response tables had no index on the survey id, so every count and every figure computation read every response of every survey. Migration `survey_003_response_survey_index` (server/civic/surveys/responses.ts) adds `idx_survey_response_survey` and `idx_survey_response_assisted_survey`. On MySQL the survey id column becomes `VARCHAR(190)` through the schema translator (it was `MEDIUMTEXT`, which cannot be indexed whole). The index key is the survey id plus the random response id: no token, person, timestamp or arrival order, so the privacy design (docs/SURVEYS.md) is unchanged. Cost: inserting 20,000 responses took 3.4 s against 2.7 s on SQLite (about 0.04 ms more per response); on MySQL it was not slower (1.2 s with the index against 3.0 s without, the first batch includes warm-up). Building the index on 200k rows took 0.4 s (SQLite) and 1.6 s (MySQL). The generated `survey.mysql.sql` needs regenerating (`npm run backend:schema`, tech lead).

## 2. Connection pool size

64 concurrent workers, 4,000 operations per step, against one database. "Spend" is the real transaction of a response (insert the spent token and the journal row, commit); "read" is a primary-key lookup. Two rounds; numbers below are round 2 (round 1 within 10 percent for spends, noisier for reads).

| Pool size | Spends per second | Spend p95 | Reads per second | Read p95 |
|---|---|---|---|---|
| 1 | 201 | 398 ms | 2,547 | 34 ms |
| 2 | 381 | 202 ms | 2,537 | 40 ms |
| 4 | 643 | 130 ms | 7,404 | 11 ms |
| 8 | 1,153 | 65 ms | 15,370 | 5.6 ms |
| 16 | 1,902 | 44 ms | 20,836 | 4.1 ms |

Throughput of spends grows in step with the pool (each spend holds a connection for about 5 ms, dominated by the commit), so the pool, not the server CPU, is what limits it at these sizes. The adapter's default is 10 (`MysqlConfig.poolSize`) and its wait queue held 200 requests when this was measured, so more than pool plus 200 simultaneous database calls were refused (the queue is 5,000 since section 5). **No default changed:** the right size depends on the number of app instances sharing the server (the container allows 151 connections in total and was shared with other work while this ran), and no load target has been agreed (S-271). Rule of thumb from the table: a spend needs a connection for about 5 ms, so 10 connections carry roughly 1,500 spends per second per instance on this machine.

## 3. Id format: VARCHAR(36), CHAR(36) or BINARY(16)

200,000 random UUIDs as primary key plus a secondary key on a second id column.

| Type | Insert 200k | Data | Indexes | Point lookup p50 / p95 |
|---|---|---|---|---|
| VARCHAR(36) utf8mb4_bin | 4.7 s | 65.8 MiB | 27.7 MiB | 0.34 / 0.74 ms |
| CHAR(36) ascii_bin | 4.3 s | 64.8 MiB | 25.7 MiB | 0.36 / 0.79 ms |
| BINARY(16) | 3.9 s | 50.6 MiB | 11.6 MiB | 0.42 / 1.06 ms |

BINARY(16) is 2.4 times smaller in the indexes and 23 percent smaller in the data, and inserts 16 percent faster; point lookups are not faster (slightly slower here, since every value passes through a buffer conversion). **No change:** the ids in the code are prefixed random strings, not UUIDs, in `VARCHAR(190)` columns, and a switch would touch every repository, every SQL text and every export for a saving that matters only at tens of millions of rows. Revisit if a table passes that size or the buffer pool stops holding the indexes.

## 4. Identity and issues hot paths (13 December 2026)

```
MEASURE_MYSQL_URL=mysql://<user>:<password>@127.0.0.1:<port> npx tsx scripts/measure-capacity.ts identity,issues
```

The statements are captured from the repositories while they run (`scripts/measure-capacity-hot.ts`), then explained. Same laptop, a MySQL 8.4.13 container used by nothing else, default settings (128 MiB buffer pool), on the Docker Desktop disk, where a commit is slow. Invented rows: identity 200,000 persons, 400,000 sessions, 50,000 households, 100,000 members, 50,000 enrolments; issues 200,000 issues, 600,000 events, 400,000 support marks, 100,000 rebuttals. Two runs on one evening; the absolute throughput of the second was often 2 to 3 times lower than of the first at small pool sizes (other work on the machine), so only the plans and large ratios are conclusions.

### Identity

Keyed already, 0.45 to 1.7 ms: the signed-in request (session join person, then roles), session touch and list, role check, sign-in by phone, one-time code read, PIN lock check.

Scanned a whole table, and got an index (p50, before and after):

| Read | Before | After |
|---|---|---|
| household of a head | `ALL` of 54k rows, 10 ms | `idx_hh_household_head`, 0.5 ms |
| household members | `ALL` of 104k rows, 27 ms | `idx_hh_member_household`, 0.6 ms |
| household pending invites | `ALL` of 16k rows, 6 ms | `idx_hh_invite_household`, 0.6 ms |
| enrolment by activation code | `ALL` of 53k rows, 18 ms | `idx_enrolments_code`, 0.6 ms |

Migrations `households_004_indexes` and `identity_005_enrolment_code_index` with their MySQL upgrades (prefix indexes, because the baseline columns are `MEDIUMTEXT`). A release with them needs `db:migrate` on a switched identity store. Their write cost was not measured.

The **rate limit check** is the slowest keyed path (12 to 16 ms): one transaction of delete, locked count, insert, commit. Its time is the commit, so its throughput grows with the pool: 68 (pool 1), 320 (8), 720 (16) a second in the second run. No change: an index cannot help, and it is the same commit cost as the survey spend in section 2.

### Issues

| Path | p50 | Note |
|---|---|---|
| issue page (row, timeline, support, rebuttals) | 3 to 4 ms | all four by index |
| has this person supported it, merge candidates of a new report | 0.7 to 1.2 ms | by index |
| public list, newest page, 500 rows read (before the change below) | 5 to 7 ms | by index |
| public list, 51 rows | 2.3 ms | the same plan |
| public feed from the start (500 events) | 2 ms | primary key range |
| support counts of 500 issues | 4 to 5 ms | by primary key |
| **all visible issues** (department and state metrics) | **0.5 to 1.6 s** | loads every visible issue into the process; no index can help |
| **moderation metrics, all time** (admin) | **0.16 to 0.33 s** | full scans, by design of the figures |

**Change made: the public list reads only the page it shows.** It read 500 rows, each with a support count, to show 50. Throughput of that query with 64 callers in the second run, pages a second (500 rows against 51 rows): pool 1: 69 / 296, pool 4: 160 / 1,083, pool 16: 721 / 4,741, pool 32: 606 / 4,494. `pageIssues` now asks for the page plus one row; a list filtered by mandal, district or constituency still reads 500 at a time, because that filter runs in the application.

**Found, not changed:** the department and state metrics load every visible issue on each call. At this volume that is half a second or more and a large allocation per request; it needs an aggregate query or a cached figure, a change to the metrics code and its privacy thresholds, not an index or a pool size.

### Pool size

| Pool | signed-in requests/s | issue pages/s | support taps/s |
|---|---|---|---|
| 1 | 380 to 410 | 80 to 250 | 23 to 48 |
| 4 | 1,460 to 1,770 | 230 to 1,120 | 135 to 160 |
| 8 | 2,900 to 3,300 | 810 to 1,790 | 240 to 250 |
| 16 | 4,400 to 5,600 | 2,360 to 3,170 | 450 to 560 |
| 32 | 3,900 to 5,200 | 2,450 to 3,770 | 740 to 820 |

Reads gain little beyond 16 connections; writes keep gaining because each waits for a commit. **The default stays 10 per store:** no load target has been agreed, the server's connection limit (151 by default) is shared by every store, instance and tool (this script itself hit it when it left its pools open), and server-class disks change the write numbers completely. Set it from a load test on the real server.

## 5. The agreed load, D7 (14 December 2026)

Target, agreed and unchanged (S-271): identity, issues, survey and audit on MySQL, 30 mixed requests a second for 10 minutes and bursts of 300 at once; p95 under 500 ms for reads and 1.5 s for writes; no 5xx (an intended 429 does not count).

```
D7_MYSQL_URL=mysql://root:<password>@127.0.0.1:<port> npm run load:d7
```

`scripts/load/d7.ts` starts the application (`tsx`, as `scripts/e2e-mysql-server.ts` does), makes 3,000 people, 2,000 issues, 5 surveys and 5 consultations through the routes, then sends 80 percent reads and 20 percent writes, with five bursts of 300.

**Met on 15 December 2026**, on one quiet developer laptop, with the change in PR 18 (the session and roles read in one query). Two full runs:

| p95 (limit) | run 1 | run 2 |
|---|---|---|
| steady reads (500 ms) | 17 ms | 16 ms |
| steady writes (1,500 ms) | 65 ms | 73 ms |
| burst reads (500 ms) | 461 ms | 467 ms |
| burst writes (1,500 ms) | 948 ms | 903 ms |
| 5xx | 0 | 0 |

Before the change, two full runs missed on burst reads only (542 and 552 ms). The server was about 90% idle during bursts while requests waited for an identity pool connection. The margin is about 7%; if a run misses, raise `PP_DB_IDENTITY_POOL` first. This is not a measurement of a server.

The earlier runs below are kept as a record. Both were on the developer laptop of the other sections, busy with other containers, against a MySQL 8.4 container of its own with default settings on the Docker Desktop disk.

| p95 (limit) | 1: before the changes, host CPU about 96% | 2: after, host CPU 73% on average, 100% at most |
|---|---|---|
| steady reads (500 ms) | 2,806 ms | 300 ms |
| steady writes (1,500 ms) | 10,370 ms | 1,101 ms |
| burst reads (500 ms) | 2,428 ms | 3,484 ms |
| burst writes (1,500 ms) | 4,960 ms | 8,630 ms |
| 5xx | 6, and 33 more answered as 401 | 0 |

The two runs are not a before-and-after of speed: the machine was loaded differently. What the changes fixed is the errors. The pool's queue of 200 refused calls ("Queue limit reached"), and the session check answered that as 401, which signs a person out; the queue is now 5,000 and a failed check is 503.

**Where the time goes** (server statement statistics of run 2):

| Statement | Calls | Average | Total |
|---|---|---|---|
| lock of the audit chain head (`SELECT ... FOR UPDATE`) | 8,112 | 132 ms | 1,069 s |
| `COMMIT` (all forms) | about 28,000 | 29 ms | about 790 s |
| each single-statement insert or update of identity and issues | 3,000 to 4,000 | 29 ms | 70 to 120 s each |
| geography unit by code | 97,286 | 0.2 ms | 24 s |

A durable write costs about 29 ms on this disk, and every audit entry is appended one at a time behind one row lock that is held over that commit, so writes queue behind each other. The buffer pool was not short (1,076 disk reads in 17.6 million requests) and at most 41 connections were open.

Diagnostic runs of 90 seconds with three bursts (`-- --seconds 90 --bursts 3`; they are not the D7 load, and the host CPU differed between them):

| Setting | burst reads p95 | burst writes p95 | host CPU average |
|---|---|---|---|
| pool 10 per store (the default), first | 781 ms | 1,745 ms | 69% |
| pool 30 per store | 582 ms | 1,421 ms | 46% |
| pool 10, commits not flushed to disk (`innodb_flush_log_at_trx_commit=2`, `sync_binlog=0`; unsafe, only to isolate the disk) | 255 ms | 340 ms | 24% |
| pool 10, again | 858 ms | 1,842 ms | 74% |

So the commit on this disk and the machine's load decide the result here; the pool of 30 may help but its run also had less other load. **No pool default changed.** To be checked in this order if the quiet run still misses: a disk where a commit takes a few milliseconds; a larger pool for identity (`PP_DB_IDENTITY_POOL`, added since); a shorter hold of the audit head lock.

## Not measured

- Partitioning of high-volume tables: nothing here is large enough to need it (the biggest, responses, is a few hundred thousand rows in any plausible first year).
- A server-class machine, a network between app and database, TLS, a warm production buffer pool, or several app instances.
- Writes under contention on the same counters (covered for correctness by the repository tests, not for speed).
- A server-class run of section 4 or 5, and the write cost of the indexes of section 4.
