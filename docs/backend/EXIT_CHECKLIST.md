# Backend exit checklist (S-277), DRAFT

**Status: draft, unsigned.** It lays the criteria of `BACKEND_ROADMAP.md` section 3 next to evidence. It signs nothing. **Rows refreshed 2026-12-20** against the repository and the records named in each row (branch `claude/s277-exit-checklist-refresh`, base `main` 4397bcb); the rest was last refreshed 2026-12-14 on branch `claude/wave8-dev3` (base `main` 24ce1b9). "Ran today" means a command run on that branch on 2026-12-14, on one developer laptop with throwaway data and a local MySQL 8.4 container. "CI" means GitHub run 49237233565 on commit `e6bfb79`, all jobs green; its code is the code of 24ce1b9 (only `docs/` differs). Rows that say "ran today" were run on 2026-12-14 and were not rerun for the 2026-12-20 edit, except where a row says otherwise. Nothing in the 2026-12-14 runs was on a server or on real data; the 2026-12-17 and later records named in rows below were made by others and are cited, not rerun here.

**D6 replaced by the owner (2026-12-21).** `WAVE8_DECISIONS.md` D6 (lead-decided, 5 minutes of loss and 1 hour to recover) no longer stands for the pilot. The owner's targets are: lose at most 24 hours of data (set 2026-12-19) and recover within 4 hours (set 2026-12-21), with bucket retention kept at 24 hours (`docs/BACKUP_SQLITE.md`). The B4 backup row is judged against these targets. D6 stays on record as the earlier lead decision, and as the aim for the MySQL path if it is ever used. **Changed on 2026-12-24:** the owner accepted up to 7 days of loss with weekly MySQL backups (`DECISIONS.md`); recovery within 4 hours is unchanged.

The targets and choices used below (`docs/decisions/WAVE8_DECISIONS.md`) are **lead-decided under the owner's delegation and reviewed by neither the owner nor counsel**.

Meaning: **met** = a test or command shows it, within the limits above; **partly** = built, with a stated gap; **not met**.

## B0

| Criterion | State | Evidence or gap |
|---|---|---|
| Decision record signed (S-246) | partly | Every question now has an answer in `DECISIONS.md` (lead-decided where the owner had deferred it). The record is not signed. |
| Contract covers every route; a test fails when a route changes without it | met | Ran today: `tests/backend/routeInventory.test.ts`. |
| Same repository suite on SQLite and on MySQL in CI (S-248, S-249) | met | CI: job "data layer on MySQL 8.4" (`npm run test:mysql`) and the unit jobs. |

## B1

| Criterion | State | Evidence or gap |
|---|---|---|
| Every table in MySQL under the right schema, placement test | partly | Ran today: `tests/civic/stores.test.ts`, `tests/backend/storeJoins.test.ts`, `tests/backend/schemaUpgrades.test.ts` (on MySQL too). The media hub and video tables (`mhub_*`, `vcast_*`) are now in the identity store list: `tests/backend/pagedLists.test.ts` (E2E-521) checks the list against the MySQL baseline and the placement check. The tests were not rerun for this edit (see the run line below). |
| No statement joins across schemas | met (static) | Ran today: `tests/backend/storeJoins.test.ts`. It reads one string literal at a time; SQL built from several literals is not seen. |
| Full vitest and Playwright pass against MySQL | partly | CI: `npm run test:mysql:app` (civic and API tests with the four stores on MySQL; three files left out, each with a reason in `tests/civic/mysqlapp/excluded.ts`) and the browser job "e2e with civic stores on MySQL 8.4". Specs that start their own server stay on SQLite. |
| SQLite to MySQL copy with row counts and checksums; rollback rehearsed (S-256) | partly | Ran today: `deploy/mysql/drills/secret-files.sh` copied the four stores (`cutover run`, `verify`) and went back (`cutover back`), accounts signing in on each side. A few synthetic rows only. S-256 also asks for two rehearsals on real data: two were run on 2026-12-17 on a restored copy of the preview server's real backup (about 112,000 rows, windows 12.8 s and 14.3 s; reports in `docs/decisions/s256-real-data-rehearsals/`). **The reports are UNSIGNED: the signature lines are empty and the data owner has not signed.** The first run failed on 580 news links over 500 characters; the plan now flags such values. Local MySQL container only: no MySQL on the VPS, no window chosen, no cutover. |

## B2

| Criterion | State | Evidence or gap |
|---|---|---|
| No citizen media on an application server's disk | not met | An S3-compatible adapter exists (`server/media/s3Store.ts`) and its tests ran today against a simulator. No bucket is provisioned; the default and staging use a local folder. |
| Metadata row, retention date and purge path per object; person deletion and takedown remove the object | partly | Ran today: the media erasure, purge and migration tests (`tests/civic/media.*.test.ts`). Retention periods are not reviewed by counsel (D4); how long backups keep erased files is open. |
| Uploads checked (type, size, scan) before readable | partly | Type and size checks. The default scanner is a heuristic, not a virus scanner. The clamd adapter was also run on 2026-12-17 against a real ClamAV (`clamav/clamav:stable`, local, signature updates off): a clean picture passed, the EICAR string was refused, an unreachable daemon left the upload pending (E2E-715, E2E-717; tracker note S-258). Not done: a clamd of its own with current signatures and an update job on a server; the default is still the heuristic. |

## B3

| Criterion | State | Evidence or gap |
|---|---|---|
| Every route has an authorisation entry; a route without one cannot be mounted | partly | Ran today: `tests/authz` passed. Whether the earlier access findings (see the handover) are all closed was not rechecked. |
| Growing lists page by cursor | partly | Ran today: `tests/backend/listPaging.test.ts`. The officer queue, admin people requests, videocast admin list, `GET /issues/mine` and lexicon changes now page by cursor (`tests/backend/pagedLists.test.ts`, E2E-520), opt-in: with no `limit` or `cursor` they answer as before (newest 200, or 100). Role requests and admin sources still return the whole list when no `limit` is sent. |
| Retryable writes accept an idempotency key | met | Ran today: `tests/civic/issues.test.ts`, `tests/backend/idempotency.test.ts` (also on MySQL). Anonymous survey and broadcast answers take no key by design. The stored answer is not written in the same transaction as the work. |

## B4

| Criterion | State | Evidence or gap |
|---|---|---|
| Backup restore timed in a drill and meeting the owner's targets (lose 24 h, recover 4 h; replace D6) | partly | Point-in-time restore rehearsed on one machine (229 s lost, 121 s to recover). That drill is the MySQL binary-log path; it is not installed on any server. The preview stack (SQLite) now has an encrypted nightly set copied to an off-server bucket (S-273, `docs/BACKUP_SQLITE.md`): a restore drill from the bucket on the real server on 2026-12-17 (5 files, 57 MB, verified in about 25 s) and a rebuild drill from the bucket on the real server recorded as 2026-12-21 (73 MB, about 32 s from bucket to ready; development mode with dummy providers; not a different machine, no media set, no production-mode start). Loss is up to a day (nightly set, with the live line now passing --with-files), which meets the owner's 24-hour target. The 4-hour recovery target looks reachable (about 32 s from bucket to ready on the same server) but is not proven: a rebuild on a different machine, including getting that machine, has not been tried. The bucket keeps copies 24 hours only. Not covered: the real database server, MySQL backups, media objects. |
| Load test hit the agreed numbers (D7) | met (one laptop) | 2026-12-15, two full runs on a quiet laptop with the change in PR 18: burst reads p95 461 and 467 ms against 500, all other targets passed, no 5xx. Never run on a server. |
| Least-privilege database user per store | met (local) | Ran today on MySQL 8.4: `tests/backend/dbSecurity.test.ts`, `tests/backend/grantsFromSchema.test.ts`. |
| Rolling deploy and rollback rehearsed | met (one machine) | Ran today: `bash scripts/deploy-rehearsal.sh` with `REHEARSAL_BASE_IMAGE` (the `Dockerfile` build path was not run): three servers on MySQL; 212 and 97 probes during the update and 163 and 74 during the rollback, none failed. Probes are reads. Never on a server. |
| Readiness review signed (S-277) | not met | Unsigned. |

## Before this can be signed

1. Close the "not met" rows: object storage (no bucket serves citizen media yet), a rebuild on a different machine inside the owner's 4-hour recovery target (7 days of loss since 2026-12-24, 4 hours to recover, which replace D6 for the pilot).
2. The owner confirms or overturns the lead-decided targets and choices (`WAVE8_DECISIONS.md`), and counsel answers the retention and location items.
3. The owner says who signs, and signs.

Signed by: ____________________   Date: ____________
