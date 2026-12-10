# Capacity and tuning measurements (S-274)

**Laptop evidence only.** Intel Core Ultra 9 275HX (24 threads), Windows 11, Node 26.13.1, MySQL 8.4.13 in a local container with a 128 MiB buffer pool, over loopback, one run on 6 December 2026 (the pool test ran twice). Absolute numbers will differ on a server; the ratios and the query plans are what carries over. All rows are generated junk in throwaway databases; no election or citizen data is involved. Re-run with:

```
MEASURE_MYSQL_URL=mysql://<user>:<password>@127.0.0.1:<port> npx tsx scripts/measure-capacity.ts [explain,pool,ids]
```

Rule followed: something changes only where the number supports it. One thing changed (the response index below); everything else is recorded as "no change".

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

Throughput of spends grows in step with the pool (each spend holds a connection for about 5 ms, dominated by the commit), so the pool, not the server CPU, is what limits it at these sizes. The adapter's default is 10 (`MysqlConfig.poolSize`) and its wait queue holds 200 requests, so more than pool plus 200 simultaneous database calls are refused. **No default changed:** the right size depends on the number of app instances sharing the server (the container allows 151 connections in total and was shared with other work while this ran), and no load target has been agreed (S-271). Rule of thumb from the table: a spend needs a connection for about 5 ms, so 10 connections carry roughly 1,500 spends per second per instance on this machine.

## 3. Id format: VARCHAR(36), CHAR(36) or BINARY(16)

200,000 random UUIDs as primary key plus a secondary key on a second id column.

| Type | Insert 200k | Data | Indexes | Point lookup p50 / p95 |
|---|---|---|---|---|
| VARCHAR(36) utf8mb4_bin | 4.7 s | 65.8 MiB | 27.7 MiB | 0.34 / 0.74 ms |
| CHAR(36) ascii_bin | 4.3 s | 64.8 MiB | 25.7 MiB | 0.36 / 0.79 ms |
| BINARY(16) | 3.9 s | 50.6 MiB | 11.6 MiB | 0.42 / 1.06 ms |

BINARY(16) is 2.4 times smaller in the indexes and 23 percent smaller in the data, and inserts 16 percent faster; point lookups are not faster (slightly slower here, since every value passes through a buffer conversion). **No change:** the ids in the code are prefixed random strings, not UUIDs, in `VARCHAR(190)` columns, and a switch would touch every repository, every SQL text and every export for a saving that matters only at tens of millions of rows. Revisit if a table passes that size or the buffer pool stops holding the indexes.

## Not measured

- Partitioning of high-volume tables: nothing here is large enough to need it (the biggest, responses, is a few hundred thousand rows in any plausible first year).
- A server-class machine, a network between app and database, TLS, a warm production buffer pool, or several app instances.
- Writes under contention on the same counters (covered for correctness by the repository tests, not for speed).
- The identity and issues stores (other developers' areas).

## Second pass, 10 December 2026: read path, civic load, pool (measurements, not targets)

**Laptop evidence only; no load numbers are agreed (S-271), so nothing below is pass or fail.** Developer laptop (Intel Core Ultra 9 275HX, Windows 11), MySQL 8.4.13 in the local `pp-mysql` container (128 MiB buffer pool, loopback), run on 10 December 2026 with other developers' MySQL suites using the same server at times, so the MySQL numbers are noisy. Invented rows only.

### Issues read path (S-268): `npm run perf:reads` and `-- --mysql`, 200,000 issues (595,200 events, about 10,100 appeals), median of 7 runs, ms

| Read | SQLite before | SQLite after 5 indexes | MySQL before | MySQL after | MySQL after ANALYZE |
|---|---|---|---|---|---|
| public list, newest first | 214 | 1.2 | 504 | 6.4 | 6.1 |
| public list, a later page | 128 | 6.6 | 250 | 7.0 | 5.9 |
| public list, one village | 0.08 | 0.06 | 1.3 | 2.0 | 1.7 |
| issue timeline | 29.5 | 0.02 | 386 | 1.1 | 0.9 |
| appeals of one issue | 0.49 | 0.02 | 3.8 | 1.4 | 1.2 |
| moderation queue (held) | 65.7 | 0.27 | 463 | 3.0 | 2.7 |
| open queue by due date | 25.3 | 0.13 | 434 | 2.3 | 1.8 |
| officer rebuttals of one issue | 0.13 | 0.12 | 1.8 | 3.4 | 3.0 |
| public feed after newest events | 0.20 | 0.19 | 1.5 | 1.7 | 1.7 |

Same plans as docs/backend/READ_PERFORMANCE.md (full scans before, the five indexes used after). Loading 200,000 issues on MySQL took 102 s. The officer rebuttals read still scans `officer_rebuttal` (about 3,600 rows); at 2 to 3 ms it is not worth an index now. Read replica: not measured, none exists (S-268 remains without replica evidence).

### Civic read paths under load (S-271): `npm run load:civic`

50 connections, 8 s per path, application in dev mode (`tsx`) on SQLite stores, empty store. No 5xx, no connection errors, no timeouts on any path.

| Path | Requests | per s | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|---|
| surveys list | 1,383 | 172 | 280 | 397 | 443 |
| registry log | 1,149 | 143 | 302 | 615 | 1,014 |
| consultations list | 656 | 82 | 573 | 688 | 1,192 |
| geography search | 1,388 | 173 | 274 | 356 | 854 |

The script prints OVER against its own proposed 250 ms p95 budget for all four; that budget is not agreed and dev mode on a laptop is not a capacity figure. The consultations list is the slowest path (p50 573 ms with an empty store) and is the first to look at; this was not investigated here.

### Connection pool (S-274): `scripts/measure-capacity.ts pool`, round 2, 64 workers, 4,000 operations per step

| Pool size | Spends per second | Spend p95 ms | Reads per second | Read p95 ms |
|---|---|---|---|---|
| 2 | 122 | 612 | 3,863 | 20.4 |
| 4 | 197 | 380 | 7,021 | 10.7 |
| 8 | 393 | 198 | 12,092 | 6.4 |
| 16 | 705 | 117 | 20,092 | 4.0 |

Spends are about 2.7 times slower than the 6 December run at pool 16 (705 against 1,902 per second) because the container was busy with other suites during this one; reads are comparable (20,092 against 20,836). Throughput still scales with pool size, as before. The pool-1 step and the explain and id-format parts were not captured in this pass (the output was cut off by the shell); the 6 December figures stand for those.

### Proposal (not applied)

Measurements support no schema change. If a pool-size change is wanted, set `poolSize` per deployment (the adapter default of 10 stays) once the number of app instances and the agreed load are known; a pool of 16 per instance roughly doubled spend throughput over 8 on this machine in both runs. Partitioning stays unmeasured and unjustified: the largest table here was 595,200 rows and every read above is index-backed.
