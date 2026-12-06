# Read performance of the issues store (S-268)

What this is: the public and queue reads of the issues store that scanned a whole table, the indexes added for them, and the numbers before and after. What it is not: a measurement of production. Every number below comes from SQLite in memory on one laptop, with invented rows, from `npm run perf:reads` (`scripts/read-perf.ts`). **No MySQL number was measured** (see "Not measured"), no read replica exists, and nothing here has run under real traffic.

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

Measured and left out: an index on `created_at` alone (the planner did not use it once `issue_moderation` existed), and one on `officer_rebuttal (issue_id)`: 0.2 ms at 200,000 issues, below the slow-query threshold.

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

## Not measured

- **MySQL.** Query plans differ (MySQL keeps its own statistics, can scan an index backwards, and has no temporary B-tree), so the SQLite plans above do not prove the MySQL plans. The indexes are in the generated MySQL baseline (`npm run backend:schema` writes `issues.mysql.sql`: the indexed text columns become `VARCHAR(190)`, three columns of 190 characters at 4 bytes are 2,280 bytes, under InnoDB's 3,072-byte limit). `EXPLAIN` on MySQL 8.4 and the timings there are still to be done, with real volume, after the cutover.
- Writes (the cost of the indexes), concurrent load, a disk-backed store, and the other stores (identity, survey, history, media hub): not looked at here. The survey and history reads are in S-274.
- The slow query log wrapper (S-267) is not yet on the integrated `Db` handles, so there is no log from a running server to read: the log in this document is the script's own.

## Read-only database for public reads

`server/data/readonly.ts`, switched on by `CIVIC_ISSUES_READ_DB_URL` (`mysql://...` with a user that has SELECT only, or `sqlite:<file>` opened read-only). Used by the public issue list and feed only (`feedPage`, `pageIssues` in `server/civic/issues/public.ts`); unset, which is the default, they use the primary as before.

- **No read replica exists.** The setting is the switch for when one does. What was tested: a SQLite file opened read-only beside the primary (tests/backend/readonly.test.ts): reads answered, every write and a second statement refused, a handle that cannot be opened or that throws falls back to the primary with a log line. The MySQL branch of `openReadOnly` was not exercised.
- Replica lag: a public issue taken down on the primary stays in the replica's list until it catches up. The list is already cached by browsers and proxies for 60 seconds, but a lag longer than that, for a takedown, is a decision for the owner before a replica is used. The single issue page (`publicIssue`) and everything about a person's own data stay on the primary for that reason.
- Not tested: a route-level request answered from a read-only database (the issues store of the tests is in memory, which cannot be opened a second time).
