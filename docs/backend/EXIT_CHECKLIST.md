# Backend exit checklist (S-277), DRAFT

**Status: draft, unsigned.** It lays the criteria of `BACKEND_ROADMAP.md` section 3 next to evidence. It signs nothing. **Refreshed 2026-12-14** on branch `claude/wave8-dev3` (base `main` 24ce1b9). "Ran today" means a command run on that branch on 2026-12-14, on one developer laptop with throwaway data and a local MySQL 8.4 container. "CI" means GitHub run 49237233565 on commit `e6bfb79`, all jobs green; its code is the code of 24ce1b9 (only `docs/` differs). Nothing here was run on a server or on real data.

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
| Every table in MySQL under the right schema, placement test | partly | Ran today: `tests/civic/stores.test.ts`, `tests/backend/storeJoins.test.ts`, `tests/backend/schemaUpgrades.test.ts` (on MySQL too). The media hub and video tables are in no store list. |
| No statement joins across schemas | met (static) | Ran today: `tests/backend/storeJoins.test.ts`. It reads one string literal at a time; SQL built from several literals is not seen. |
| Full vitest and Playwright pass against MySQL | partly | CI: `npm run test:mysql:app` (civic and API tests with the four stores on MySQL; three files left out, each with a reason in `tests/civic/mysqlapp/excluded.ts`) and the browser job "e2e with civic stores on MySQL 8.4". Specs that start their own server stay on SQLite. |
| SQLite to MySQL copy with row counts and checksums; rollback rehearsed (S-256) | partly | Ran today: `deploy/mysql/drills/secret-files.sh` copied the four stores (`cutover run`, `verify`) and went back (`cutover back`), accounts signing in on each side. A few synthetic rows only. S-256 also asks for two rehearsals on real data: not done. |

## B2

| Criterion | State | Evidence or gap |
|---|---|---|
| No citizen media on an application server's disk | not met | An S3-compatible adapter exists (`server/media/s3Store.ts`) and its tests ran today against a simulator. No bucket is provisioned; the default and staging use a local folder. |
| Metadata row, retention date and purge path per object; person deletion and takedown remove the object | partly | Ran today: the media erasure, purge and migration tests (`tests/civic/media.*.test.ts`). Retention periods are not reviewed by counsel (D4); how long backups keep erased files is open. |
| Uploads checked (type, size, scan) before readable | partly | Type and size checks. The default scanner is a heuristic, not a virus scanner; the clamd adapter was tested against a fake daemon only. |

## B3

| Criterion | State | Evidence or gap |
|---|---|---|
| Every route has an authorisation entry; a route without one cannot be mounted | partly | Ran today: `tests/authz` passed. Whether the earlier access findings (see the handover) are all closed was not rechecked. |
| Growing lists page by cursor | partly | Ran today: `tests/backend/listPaging.test.ts`. Not paged as of 2026-12-11: officer queue, admin people requests, videocast admin list, `GET /issues/mine`, lexicon changes; role requests and admin sources when no `limit` is sent. |
| Retryable writes accept an idempotency key | met | Ran today: `tests/civic/issues.test.ts`, `tests/backend/idempotency.test.ts` (also on MySQL). Anonymous survey and broadcast answers take no key by design. The stored answer is not written in the same transaction as the work. |

## B4

| Criterion | State | Evidence or gap |
|---|---|---|
| Backup restore timed in a drill and meeting the targets (lose 5 min, recover 1 h, D6) | not met | Point-in-time restore rehearsed on one machine (229 s lost, 121 s to recover). No off-server destination and nothing installed, so no server meets the loss target. The preview stack (SQLite) has scripts for a daily set, a pull to a second computer and a rebuild (`docs/BACKUP_SQLITE.md`, rehearsed with SYNTHETIC data on one machine): a daily set can lose a day of changes, far over the target. |
| Load test hit the agreed numbers (D7) | met (one laptop) | 2026-12-15, two full runs on a quiet laptop with the change in PR 18: burst reads p95 461 and 467 ms against 500, all other targets passed, no 5xx. Never run on a server. |
| Least-privilege database user per store | met (local) | Ran today on MySQL 8.4: `tests/backend/dbSecurity.test.ts`, `tests/backend/grantsFromSchema.test.ts`. |
| Rolling deploy and rollback rehearsed | met (one machine) | Ran today: `bash scripts/deploy-rehearsal.sh` with `REHEARSAL_BASE_IMAGE` (the `Dockerfile` build path was not run): three servers on MySQL; 212 and 97 probes during the update and 163 and 74 during the rollback, none failed. Probes are reads. Never on a server. |
| Readiness review signed (S-277) | not met | Unsigned. |

## Before this can be signed

1. Close the "not met" rows: object storage, a restore that meets the loss target.
2. The owner confirms or overturns the lead-decided targets and choices (`WAVE8_DECISIONS.md`), and counsel answers the retention and location items.
3. The owner says who signs, and signs.

Signed by: ____________________   Date: ____________
