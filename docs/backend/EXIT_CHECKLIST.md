# Backend exit checklist (S-277), DRAFT

**Status: draft, unsigned.** It lays the criteria of `BACKEND_ROADMAP.md` section 3 next to evidence. It signs nothing. **Rows refreshed 2026-12-26** against `main` 737edbc. In the rows:

* "CI" means GitHub run 51852500087 on commit `737edbc` (2026-12-25), all five jobs green: unit tests on Ubuntu and Windows, the data layer on MySQL 8.4, the browser tests with the stores on MySQL, and the checks job.
* "Rerun 2026-12-26" means the named tests run again on one developer PC without MySQL (34 files, 422 passed, 11 skipped, across the files named below).
* "Server" means the preview server (teluguvoter.com), read on 2026-12-26: it runs release `737edbc`. It is not the launch server.
* Anything with an earlier date was made then and is cited, not rerun.

**D6 replaced by the owner (2026-12-21).** `WAVE8_DECISIONS.md` D6 (lead-decided, 5 minutes of loss and 1 hour to recover) no longer stands for the pilot. The owner's targets are: lose at most 24 hours of data (set 2026-12-19) and recover within 4 hours (set 2026-12-21), with bucket retention kept at 24 hours (`docs/BACKUP_SQLITE.md`). The B4 backup row is judged against these targets. D6 stays on record as the earlier lead decision, and as the aim for the MySQL path if it is ever used. **Changed on 2026-12-24:** the owner accepted up to 7 days of loss with weekly MySQL backups (`DECISIONS.md`); recovery within 4 hours is unchanged.

The targets and choices used below (`docs/decisions/WAVE8_DECISIONS.md`) are **lead-decided under the owner's delegation and reviewed by neither the owner nor counsel**.

Meaning: **met** = a test or command shows it, within the limits above; **partly** = built, with a stated gap; **not met**.

## B0

| Criterion | State | Evidence or gap |
|---|---|---|
| Decision record signed (S-246) | partly | Every question now has an answer in `DECISIONS.md` (lead-decided where the owner had deferred it). The record is not signed. |
| Contract covers every route; a test fails when a route changes without it | met | CI; rerun 2026-12-26: `tests/backend/routeInventory.test.ts`. |
| Same repository suite on SQLite and on MySQL in CI (S-248, S-249) | met | CI: job "data layer on MySQL 8.4" (`npm run test:mysql`) and the unit jobs. |

## B1

| Criterion | State | Evidence or gap |
|---|---|---|
| Every table in MySQL under the right schema, placement test | partly | Server: the audit, identity, issues and survey stores are on MySQL since 2026-12-23. **The content, history, shared and idempotency stores are still on SQLite** (`MYSQL_ON_VPS.md`), so "every table" is not true. Placement and schema tests: CI (`tests/civic/stores.test.ts`, `tests/backend/storeJoins.test.ts`, `tests/backend/schemaUpgrades.test.ts`, `tests/backend/pagedLists.test.ts` E2E-521). |
| No statement joins across schemas | met (static) | CI; rerun 2026-12-26: `tests/backend/storeJoins.test.ts`. It reads one string literal at a time; SQL built from several literals is not seen. |
| Full vitest and Playwright pass against MySQL | partly | CI: `npm run test:mysql:app` (civic and API tests with the four stores on MySQL; some files left out, each with a reason in `tests/civic/mysqlapp/excluded.ts`) and the browser job "e2e with civic stores on MySQL 8.4". Specs that start their own server stay on SQLite. |
| SQLite to MySQL copy with row counts and checksums; rollback rehearsed (S-256) | met | Two rehearsals on real data signed by the data owner (2026-12-23, reports 3 and 4 in `docs/decisions/s256-real-data-rehearsals/`: every table the same, windows 11.2 s and 14.4 s), then the server was switched the same day (all four stores matched, 164,457 audit rows, about 27 s down). Going back was rehearsed with `deploy/mysql/drills/secret-files.sh` on a few synthetic rows (2026-12-14) and by automated tests; **going back after a switch on a server has not been done**. |

## B2

| Criterion | State | Evidence or gap |
|---|---|---|
| No citizen media on an application server's disk | partly | Residents' photos, voice notes, profile photos, candidate photo submissions and phone recordings are no longer accepted (owner, 2026-12-22; `tests/civic/uploads.off.test.ts`, rerun 2026-12-26). Server: `RESIDENT_UPLOADS_ENABLED` is not set, so they are off. **Still possible on the server's disk:** officer verification letters, staff consultation audio and files stored before the change (the 2026-12-23 backup found no photo or recording files). No bucket serves media. |
| Metadata row, retention date and purge path per object; person deletion and takedown remove the object | partly | CI; rerun 2026-12-26: the media erasure, purge and migration tests (`tests/civic/media.*.test.ts`). Retention periods are not reviewed by counsel (D4); how long backups keep erased files is open. |
| Uploads checked (type, size, scan) before readable | partly | Residents' uploads are refused (row above). The uploads still allowed get type, size and built-in checks, which are **not a virus scanner**. No ClamAV is installed; the clamd adapter stays in the code, switched off (tried once against a local ClamAV on 2026-12-17; S-258 is retired). |

## B3

| Criterion | State | Evidence or gap |
|---|---|---|
| Every route has an authorisation entry; a route without one cannot be mounted | partly | CI; rerun 2026-12-26: `tests/authz`. The rule is enforced by tests, not by the running server. Of the findings in API_DESIGN.md, the missing second factor on media, video, poll, photo, takedown and count-day actions is closed (2026-12-26: one code per 15 minutes, E2E-719, E2E-720). Hamlet review and survey administration still ask for a role only, because moderators and panel members cannot set up a code; the other two findings were not rechecked. |
| Growing lists page by cursor | partly | CI; rerun 2026-12-26: `tests/backend/listPaging.test.ts`, `tests/backend/pagedLists.test.ts` (E2E-520). Role requests and admin sources answer at most 200 and give `next_cursor` when there is more; the console follows it. The officer queue, admin people requests, videocast admin list, `GET /issues/mine` and lexicon changes page by cursor, opt-in: with no `limit` or `cursor` they answer the newest 200 (or 100) and give no cursor. |
| Retryable writes accept an idempotency key | met | CI; rerun 2026-12-26: `tests/civic/issues.test.ts`, `tests/backend/idempotency.test.ts`. Anonymous survey and broadcast answers take no key by design. The stored answer is not written in the same transaction as the work. |

## B4

| Criterion | State | Evidence or gap |
|---|---|---|
| Backup restore timed in a drill and meeting the owner's targets (lose 7 days, recover 4 h) | met, with limits | 2026-12-24: rebuild on a different computer (the owner's Windows PC) from the bucket copies and the two keys kept off the server: 203 s to fetch, ready 327 s after empty volumes; all 115 tables, encrypted fields and the audit chain checked (`MYSQL_ON_VPS.md`). Server: MySQL backup weekly, Sunday 23:00 US Eastern; the first scheduled weekly run is due 2026-12-27 and has not happened yet. **Not covered:** getting a new server, DNS and certificate, reaching the bucket with the server gone, a sign-in and sending mail; `staging.env` is in no backup. |
| Load test hit the agreed numbers (D7) | met (one laptop) | 2026-12-15, two full runs on a quiet laptop with the change in PR 18: burst reads p95 461 and 467 ms against 500, all other targets passed, no 5xx. Never run on a server. |
| Least-privilege database user per store | met (local) | CI: `tests/backend/dbSecurity.test.ts`, `tests/backend/grantsFromSchema.test.ts`. The grants on the server were not read. |
| Rolling deploy and rollback rehearsed | met (one machine) | 2026-12-14: `bash scripts/deploy-rehearsal.sh` with `REHEARSAL_BASE_IMAGE` (the `Dockerfile` build path was not run): three servers on MySQL; 212 and 97 probes during the update and 163 and 74 during the rollback, none failed. Probes are reads. The preview server has one app container, so a rolling deploy has not been done there. |
| Readiness review signed (S-277) | not met | Unsigned. |

## Before this can be signed

The only "not met" row is the signature itself. The exit criteria say "done means all of these", so each "partly" row has to be either closed or accepted by the signer as a known gap:

| Gap | Who can act |
|---|---|
| Content, history, shared and idempotency stores still on SQLite | Owner: move them, or accept |
| Some tests do not run against MySQL | Owner accepts, or development work |
| Officer letters and consultation audio stored on the server, with no virus scanner | Owner: accept, turn those uploads off, or add a scanner |
| Retention periods and how long backups keep erased files | Counsel |
| Some earlier access findings open (second factor for hamlet and survey review not possible yet; two others not rechecked); some lists give no cursor unless asked | Development work |
| Decision record (S-246) and this review unsigned | Owner |

The owner also confirms or overturns the lead-decided targets and choices (`WAVE8_DECISIONS.md`), and says who signs.

Signed by: ____________________   Date: ____________
