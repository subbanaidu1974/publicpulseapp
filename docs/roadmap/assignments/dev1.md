# Developer 1: data layer, cutover, backup, read speed

Branch `claude/wave9-dev1`. Rules: `docs/roadmap/assignments/README.md`. Decisions that bind you: L4, L5, L7, L12, L15, L17. Test ids: E2E-502 to 521. Dev server port 3101.

## Files you alone edit
`server/data/**`, `deploy/mysql/**` (LF), `scripts/cutover.ts`, `scripts/mysql-backup.ts`, `scripts/restore-drill.ts`, `scripts/load/**`, `scripts/read-perf*.ts`, `tests/backend/**`, `tests/load/**`, `docs/backend/CUTOVER.md`, `docs/backend/READ_PERFORMANCE.md`, `docs/backend/MYSQL_ON_VPS.md`, `e2e/db-deadline.spec.ts` (new), `e2e/window.spec.ts`, `e2e/civic-moderation.spec.ts`.
For the 503 answer and its banner you may also edit `server/degraded.ts`, `server/http/**`, `src/components/DegradedBanner.tsx` and `src/api/client.ts` (no other agent touches them). Phase 2 only: the list routes you page for S-277 (`server/civic/officers/**`, `server/people-api.ts`, `server/civic/videocast/**`, `server/civic/issues/**` list routes, the lexicon-changes list) and `server/civic/consultations/**` audio headers. Not yours: `server/authz/table.ts`, `package.json`, `.env.example`, OpenAPI and route inventory files (send the lead the lines).

## Phase 1, in this order

### 1. S-302 (new child story of S-256): connection wait deadline
Build: a wait deadline for a database connection on stores switched to MySQL (L4: 10 s default, setting to change it, 0 turns it off). A request that exceeds it is answered `503` with `Retry-After` and the plain notice "service busy, try again". SQLite stores are untouched. Today the pool queue holds 5,000 statements with no deadline (wave 8 D7).
Acceptance (all must hold to close S-302): with every connection held, the request answers 503 + Retry-After within about the deadline; when connections are freed the same request succeeds; setting 0 and SQLite stores behave as before; the browser shows the banner instead of a hung page.
Tests: `@E2E-502` MySQL, every connection held, 503 and Retry-After; `@E2E-503` recovery after the connections are freed; `@E2E-505` SQLite store unaffected and setting 0 disables; `@E2E-504` browser test `e2e/db-deadline.spec.ts` (needs a MySQL-backed server: use `scripts/e2e-mysql-server.ts` as `window.spec.ts`-style specs do; ask the lead for the run slot).
Video (QA 1 records it): every database connection is held; a resident opening the issues list sees "service busy, try again" within about 10 seconds, not a hung page; the connections are freed and the list loads.

### 2. S-256 (parent, stays blocked): rehearsal kit and window test
Build: one command runs prepare, plan, window, run, verify and back on a COPY of a data folder (never the real `data/`) and writes a report with row counts, per-table checksums, timings and an empty signature line. Run it on a large invented data set to measure the read-only window; that report is headed SYNTHETIC. Check what `scripts/cutover.ts` and `server/data/cutover.ts` already do before adding anything.
Tests: `@E2E-506` the kit's report has counts, checksums, timings, an empty signature line and the SYNTHETIC heading; `@E2E-507` `e2e/window.spec.ts` (read-only window: a resident can read, a new report is refused with a plain notice, after the window the report goes through); `@E2E-508`, `@E2E-509` spare.
Video: the window flow in `e2e/window.spec.ts`.
Leave blocked: an off-server backup, two rehearsals on a copy of real data, the owner's signature and window choice. Say that in your hand-back; do not write the tracker note.

### 3. S-273 (parent, stays blocked): restore rehearsal, off-server copy stand-in, timers
Build: (a) repeat the point-in-time restore rehearsal after the log-reader rewrite and time it against D6 (lose at most 5 minutes, recover within 1 hour); (b) rehearse shipping the backup and logs to the local MinIO as a second place (this proves the scripts, not that a copy is off the server: say so in the report); (c) an install script for the backup timers with a dry-run mode (LF, under `deploy/`), and a check command that prints the age of the last backup and of the last shipped log and exits non-zero past a limit; (d) a drill report template with result fields empty.
Tests: `@E2E-514` timed rehearsal record (headed SIMULATED); `@E2E-515` ship and restore through MinIO (skipped when MinIO is absent); `@E2E-516` timer installer dry run prints and changes nothing; `@E2E-517` backup-age check passes on a fresh backup and fails on an old one.
No video. Evidence: the rehearsal log and the age-check output.

## Phase 2 (starts when the lead says), in this order

### 4. S-268 (parent, stays blocked): cache headers and replica lag
Build per L5: scope export `private`; issue media stays `private`; the consultation audio `If-None-Match` compares a list of tags and `*`. Re-run the local replica rehearsal (`docker-compose.replicas.yml`, your own project name) after the S-302 change and record the 5-second lag check.
Tests: `@E2E-510` scope export header; `@E2E-511` issue media header; `@E2E-512` audio If-None-Match with a list; `@E2E-513` `e2e/civic-moderation.spec.ts` (a moderator takes an issue down; the public list no longer shows it; reopening the unchanged list is answered 304 from the browser cache).
Video: the takedown flow with the 304 visible (a small overlay or a log line in the test output; if the browser hides 304, assert it through the network log).

### 5. S-277 (parent, lead closes it): page the lists
Build: page the five lists the backend checklist says are not paged (officer queue, people requests, videocast admin, my issues, lexicon changes) with the repository's existing cursor style, no response shape change for the first page; and put the media hub and video tables in a store list in `server/data`. If paging one of them would collide with developer 5's pilot limits, tell the lead and do that list last.
Tests: `@E2E-520` each list pages and the first page is unchanged; `@E2E-521` the store list includes the media hub and video tables. Send the lead the response-shape and route-inventory lines.

### 6. S-271 (BUILD, only story the agents could close): burst reads
Read `docs/decisions/WAVE8_DECISIONS.md` D7 and the S-271 tracker note first. The branches `claude/load-burst-reads` and `claude/d7-burst-reads` hold nothing beyond the wave 8 merge (L14). Find where burst reads (300 concurrent) spend their time: which route, waiting for a connection or running the query. Fix the cause without changing the D7 targets (p95 under 500 ms reads, 1.5 s writes, no 5xx). Do NOT run `npm run load:d7` yourself unless the lead gives you the quiet slot: the lead runs it three times, alone (L15).
Tests: `@E2E-518` a regression test for the cause you find; `@E2E-519` spare. The story closes only if all three recorded runs meet every limit and CI is green; say honestly if you could not find a cause.

## Untouched
The three MySQL-run exclusions in `tests/civic/mysqlapp/excluded.ts` stay (L7). The content, history and shared stores stay on SQLite (L12). Do not switch any store to MySQL anywhere but tests. Do not edit the tracker.
