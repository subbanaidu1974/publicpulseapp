# Backend exit checklist (S-277), DRAFT

**Status: draft, unsigned, and blocked.** The readiness review is the owner's decision (who signs, against which recovery and load targets). This page only lays the criteria of `BACKEND_ROADMAP.md` section 3 next to the evidence the repository holds, as seen from branch `stories/dev4c` on 2026-12-05. **Updated 2026-12-08 for three rows only** (S-246, the CI MySQL job, object storage) and for the owner's answers below; every other row is still as of 2026-12-05 and was not rechecked. It signs nothing, and no cell was filled in from memory of other branches: "unknown" means I did not look.

Meaning: **met** = a test or a command run in this branch shows it; **partly** = built, with a stated gap; **not met**; **unknown** = not checked here.

## B0

| Criterion | State | Evidence or gap |
|---|---|---|
| Decision record signed (S-246) | partly | Recorded in `DECISIONS.md` (database stays on the VPS until launch, then an Indian region). Provider, managed or self-run, budget, Redis and video upload are deferred by the owner, and the record is not signed. |
| Contract covers every route; a test fails when a route changes without it | met | `tests/backend/routeInventory.test.ts`, shapes for 387 of 387 operations (`docs/backend/API_DESIGN.md`). The generated files must be regenerated after merging (`npm run backend:contract`). |
| Same repository suite on SQLite and on MySQL in CI (S-248, S-249) | met | CI starts MySQL 8.4 and runs every both-engine suite there; the dev to main pull request had a green run on `3358157` (2026-12-09 UTC). |

## B1

| Criterion | State | Evidence or gap |
|---|---|---|
| Every table in MySQL under the right schema, placement test | partly | Generated baselines exist (`server/data/schema/*.mysql.sql`); `issues.mysql.sql` is stale after S-268 until regenerated. |
| No statement joins across schemas | unknown | Not checked here. |
| Full vitest and Playwright pass against MySQL | not met | Not run by me. |
| One-time SQLite to MySQL copy with row counts and checksums; rollback rehearsed (S-256) | not met | Not done; the app stays single-replica until that cutover (`docs/DEPLOYMENT.md` section 8). |

## B2

| Criterion | State | Evidence or gap |
|---|---|---|
| No citizen media on an application server's disk | not met | The media store is still a local folder. Provider chosen 2026-12-08 (Google Cloud Storage, private bucket, users' photos only) but nothing is provisioned and no S3 adapter exists; staging keeps the local folder until launch (`DECISIONS.md`). |
| Metadata row, retention date and purge path per object; person deletion and takedown remove the object | partly | Takedown, replace and delete are in the new upload journey (`tests/contract/journeys.ts`, `mediaStoreJourney`). Person deletion and retention purge: not checked here. |
| Uploads checked (type, size, scan) before readable | partly | Type and size checks are exercised. The scanner is a heuristic stand-in, not a virus scanner. |

## B3

| Criterion | State | Evidence or gap |
|---|---|---|
| Every route has an authorisation entry; a route without one cannot be mounted | partly | `server/authz/table.ts` and its tests pass; the tech lead must add entries for routes merged from other branches. Several access findings are open (see the handover). |
| Growing lists page by cursor | partly | Issue lists, role requests and audit entries page (`server/http/paging.ts`). Feed, news, videos, reports: not checked here. |
| Retryable writes accept an idempotency key | met | Issue report, me-too, upload completion (S-265) and the issue confirmation vote `POST /issues/:id/confirm` (S-277) take an optional `Idempotency-Key`; `tests/civic/issues.test.ts` ("S-277: a confirmation vote retried with its key...") shows a retry replays the first answer with one vote stored, a different vote under the same key gets 422, a new key still obeys the one-vote rule, and another person with the same key is a separate request. Anonymous survey and broadcast answers take no key by design (a person-scoped record would tie a person to an answer built to have none). Limits: the stored answer is not written in the same transaction as the work, and a 4xx answer is replayed too. |

## B4

| Criterion | State | Evidence or gap |
|---|---|---|
| Backup restore timed in a drill and meeting agreed targets | partly | MySQL drill timed on a laptop with synthetic data (`docs/RUNBOOK.md` section 8); SQLite backup and drill ran (section 9). The targets are an unconfirmed proposal. Point-in-time restore has never run. |
| Load test hit the agreed numbers | not met | No numbers agreed; a read-latency script exists (`npm run perf:reads`) and is not a load test. |
| Least-privilege database user per store | partly | Grants and their test exist (`tests/backend/dbSecurity.test.ts`, needs MySQL); not run by me. |
| Rolling deploy and rollback rehearsed | not met | Written down (`docs/DEPLOYMENT.md` section 9), a migration job and a replicas compose file exist (S-275); nothing was started or rehearsed. |
| Readiness review signed (S-277) | not met | Blocked on the owner. This page is unsigned. |

## What the owner has to decide before this can be signed

1. Recovery targets (proposal: lose under 5 minutes, recover in under 1 hour) and the load numbers. **Owner, 2026-12-08: decide later for both**; the load numbers depend on the launch size.
2. Whether public issue lists may read from a replica that lags a takedown (`docs/backend/READ_PERFORMANCE.md`). **Owner, 2026-12-08: acceptable.**
3. Who signs and on what date, once the "not met" rows are closed.

Signed by: ____________________   Date: ____________
