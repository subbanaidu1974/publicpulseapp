# Wave 9 roadmap

Written 2026-12-15 by the planner, for the owner. Branch `claude/wave9-integration`. The machine-readable copy is `docs/roadmap/wave9-plan.json`; the two files say the same thing.

This is a plan only. No code was written, nothing was committed, no test suite was run to make it.

## 1. The short answer

* The tracker holds **38** open stories in the six epics, not 39. S-176, S-178 and S-183 are open too, but their epics are Geo data, Identity and Data, so they are outside this wave (section 11).
* **1 story can be finished by agents** (S-271), and only if a load run passes on a quiet machine.
* **24 stories can be prepared**: agents build everything that needs no outside party, and each story then waits on one named real-world step.
* **13 stories have nothing useful left for agents.** They wait on you or on an outside party.
* So the tracker will still show about 37 of these stories blocked at the end. That is the honest result. The real progress is in the code built inside the 24 prepared stories. To make that progress visible, the plan proposes **8 small new stories** (S-302 to S-309) for the buildable parts; those can be closed with tests (section 4).
* **One step from you unblocks the most:** S-204 (read the two election commission sites) holds 12 stories.

Three classes are used below:

| Class | Meaning |
|---|---|
| BUILD | Agents can meet the acceptance fully. |
| PREPARE | Agents build simulators, switches, tests and send-ready packages. The story stays blocked on one named real-world step. |
| OWNER | Nothing useful for agents. The reason is given. |

## 2. Rules every agent keeps

1. **Nothing leaves the machine.** No mail, letters, requests to counsel, vendors or election bodies. No new accounts, no spending, no contracts. No download of software or files. Agents may draft and prepare.
2. **Done means done.** A story is marked done only when its acceptance is truly met. A story that needs a real-world fact (a registered entity, counsel approval, a real vendor run, a signature, a real recording) stays blocked, with a note naming exactly what is missing.
3. **Nothing is made up.** No invented evidence, approvals, signatures, counsel text, owners, dates, source data, prices or numbers. Release-gate rows stay as they are: 0 of 18. Legal artefacts stay DRAFT.
4. **No real personal data. No pretending to be a real organisation.** Invented data is marked SAMPLE, SYNTHETIC or SIMULATED wherever it is shown or filed.
5. **The lead may decide product and design questions.** Each one goes in `docs/decisions/WAVE9_DECISIONS.md`, marked lead-decided, not reviewed by the owner or counsel. The lead may **not** approve downloads, spending, accounts, outside messages or legal sign-off. Those stay with you.
6. **One developer, one branch, one set of files.** Each developer works in a git worktree on `claude/wave9-devN`. Two developers never edit the same file. The lead integrates. Shared files are edited by the lead only (section 7).
7. **Windows and line endings.** Many files end lines with CRLF; scripts under `deploy/`, `*.sh` and `*.mjs` use LF (`.gitattributes`). An edit keeps the file's own line endings. A diff that touches every line of a file is rejected.
8. **Tests for every story.** Automated tests carry an id listed on the story in the tracker. Where a person can see the flow in a browser, there is also a Playwright test.
9. **QA is independent.** QA agents re-run the tests themselves, on the integration branch, and record a video of each browser flow. Videos are kept outside git.
10. **New switches are off by default.** The live site is deployed from the `dev` branch. A new guard that refuses to start, or a new limit, must not change the live site until you turn it on.
11. **Agents stop only programs they started.** Another project's containers are running on this machine; agents do not touch them.
12. **A test that needs a real service says "skipped" when the service is absent.** It never says "passed".

## 3. The six epics, story by story

### Organisation (1 story)

| Story | Class | Why |
|---|---|---|
| S-169 Form the operating entity | OWNER | Registration, a board, a bank account and a signed host agreement are acts of people. The checklist exists. The lead only lists which documents still hold an entity placeholder. |

### Compliance (4 stories)

| Story | Class | Why |
|---|---|---|
| S-170 Counsel memo and approved notice text | PREPARE | The package is send-ready but older than the current build. Agents refresh it and add the questions opened since (retention, where files are held). Blocked on: you choose counsel and send it; counsel replies. |
| S-171 Real grievance officer | PREPARE | Agents make the contact come from one setting, stop showing a fake address, and add a test that finds every leftover placeholder. Blocked on: you name the person and a watched mailbox. |
| S-175 Telugu audio in three dialects | OWNER | Needs a linguist, speakers and a studio. The brief, guide and checker exist. Only needed when the phone-call channel is switched on. |
| S-177 ADR consent request | OWNER | The package is send-ready. It needs the entity's signatory (S-169) to sign and send it. |

### Providers (4 stories)

| Story | Class | Why |
|---|---|---|
| S-172 SMS gateway and DLT | PREPARE | Agents write a register of every SMS text the app sends, test that the code uses only those, and make the simulator reject anything else. Blocked on: the entity, a gateway contract, DLT registration, and codes received on real handsets on four carriers. |
| S-173 Number-intelligence trial | PREPARE | Agents move the field mapping into a checked file and build a trial runner that reports counts only. Blocked on: a vendor, a signed data-processing agreement, and consent from test-number owners. |
| S-174 Real key service | PREPARE | Short-lived credentials are built and tested against a fake. Agents add drill commands (run against the fake, marked SIMULATED) and let the contract tests run against the real service once it exists. Blocked on: the entity, a cloud account, the role and its settings on the server. |
| S-179 Real mail vendor | PREPARE | The Brevo adapter is built. Agents make the daily cap hold across restarts and servers, and write DNS-check and deliverability commands for later. Blocked on: a domain under the entity, DNS records, the key on the server, a real send. |

### Release (3 stories)

| Story | Class | Why |
|---|---|---|
| S-180 Release gate, 18 rows | PREPARE | Agents bring each row's "automated so far" text up to date (row 4 is stale) and re-run the supporting reports. Blocked on: you name owners, dates and approvers; people attach evidence; two approvers sign. |
| S-181 Independent review | PREPARE | Agents refresh the review pack and the scope document to the current build. Blocked on: you choose independent reviewers; they report. |
| S-182 Pilot in 3 mandals | PREPARE | Agents build the pilot limits as a switch and do a dry run with invented participants, marked SIMULATED. Blocked on: your decisions on what is deferred, your choice of mandals, and a real pilot. |

### Elections (14 stories)

| Story | Class | Why |
|---|---|---|
| S-204 Source clearance | PREPARE | The lead tries again to read the sites (pages only, nothing saved) and finishes the request letters. Developer 4 builds an intake folder so a file you save imports with one command. Blocked on: you read the two commission sites, then save the files or send the letters. |
| S-205 Telangana gram panchayat 2025 | OWNER | No cleared file exists. A column mapping cannot be written before the real file is seen. |
| S-206 Telangana gram panchayat 2019 | OWNER | Same. Party totals are already loaded. |
| S-207 Telangana MPTC and ZPTC | OWNER | Same. Whether a round after 2019 was held is unknown and is not guessed. |
| S-208 Andhra Pradesh gram panchayat 2021 | OWNER | Same. Partial totals are already loaded. |
| S-209 Andhra Pradesh gram panchayat 2013 | PREPARE | Agents build the table that places undivided-state units in today's two states, from data already in the repository, and the comparability note. Unresolved units are listed, not guessed. Blocked on: S-204 and the files. |
| S-210 Andhra Pradesh MPTC and ZPTC 2021 | OWNER | No cleared file and no readable source. |
| S-211 MPTC and ZPTC 2014 | PREPARE | Reuses the S-209 table. Blocked on: S-204 and the files. |
| S-213 Join to LGD codes and Telugu names | OWNER | Built and tested on the invented sample. Only a real match rate is missing, and that needs real rows. QA re-runs it and records a video. |
| S-214 Drill-down | OWNER | Built on the sample. Needs real rows and the Telugu review. QA re-runs it and records a video. |
| S-215 Trends | OWNER | Built on the sample. Needs real rows for two cycles. QA re-runs it and records a video. |
| S-216 Backing-party tallies | OWNER | Built on the sample. Needs rows where the source itself states the party. QA re-runs it and records a video. |
| S-217 Links from constituency pages | OWNER | Built on the sample. Needs real rows. QA re-runs it and records a video. |
| S-218 Telugu review and accessibility | PREPARE | Agents build the command that applies your returned review file, and a screen-reader check sheet. Blocked on: a native speaker fills the review file; a person does the screen-reader pass. |

### Backend (12 stories)

| Story | Class | Why |
|---|---|---|
| S-256 Cutover to MySQL | PREPARE | Agents build the missing 10-second connection deadline (answer 503), which wave 8 said must exist before any switch, and a rehearsal kit that writes a report ready to sign. Blocked on: an off-server backup, two rehearsals on a copy of real data, your signature, your choice of window. |
| S-257 Object storage | PREPARE | Agents adapt the bucket script to Google Cloud Storage's rule format (tested on paper only) and write the provisioning checklist. Blocked on: the cloud account, billing, keys and the CDN choice. |
| S-258 Media service | PREPARE | Agents add uploads in parts and a scan queue, and test against the MinIO image already on this machine. Blocked on: a real bucket, and your yes to a ClamAV image and an image library. |
| S-259 Move existing files | PREPARE | The tool is built. Agents add a resume test and a timed rehearsal on invented files. Blocked on: a real bucket and your approval of the production run. |
| S-260 Video pipeline | PREPARE | Agents fix range requests, which today load a whole video into memory, and make the encode test ready to run. Video serving stays off. Blocked on: your yes to an ffmpeg download, a real encode, and your decision to release video upload at all. |
| S-261 CDN and cost report | PREPARE | The report is built. Agents add a blank price file and tests with marked test prices. Blocked on: a CDN account, a budget, real prices. |
| S-268 Read performance | PREPARE | Headers, indexes and the lag check are built. Agents close three open cache-header questions. Blocked on: a second database server and a day of its slow query log. |
| S-270 Media API v2 | PREPARE | The API is built but the Watch and News tabs do not use it. Agents wire them in. Blocked on: a real encode to check renditions and posters (same ffmpeg yes as S-260). |
| S-271 Suites on MySQL and load tests | **BUILD** | The suites run on MySQL in CI. The load run missed one number (burst reads 542 ms against 500) on a busy laptop. Agents find the cause, then the lead reruns on a quiet machine. Done only if every limit is met. |
| S-273 Backup and restore | PREPARE | Agents repeat the restore rehearsal, rehearse the off-server copy against a local stand-in, and write the timer installer and a backup-age check. Blocked on: you choose and create the off-server place; a timed drill from it. |
| S-276 Runbooks and API reference | PREPARE | Agents walk every runbook command locally and serve the API reference from the app. Blocked on: a named on-call person and a rehearsal on a real server. |
| S-277 Backend readiness review | PREPARE | Agents page the five lists the checklist says are not paged, and the lead refreshes the checklist. Blocked on: the not-met rows closed on real infrastructure, and your signature. |

Counts: BUILD 1, PREPARE 24, OWNER 13.

## 4. New small stories the lead should add

A blocked parent cannot be closed, but the code built inside it can be tested and closed on its own. The lead adds these to the tracker (ids follow the current highest, S-301) and ties the tests to them. The parent keeps its note saying what is still missing.

| New story | From | What it is | Developer |
|---|---|---|---|
| S-302 | S-256 | Database connection wait deadline answered with 503 | 1 |
| S-303 | S-260 | Range requests read only the bytes asked for | 2 |
| S-304 | S-179 | Daily mail cap proved to hold across a restart and across servers (**corrected by the lead, L6: the shared store already exists from S-264; this story adds tests and the pilot setting**) | 3 |
| S-305 | S-171 | Grievance contact from one setting; no placeholder address shown | 5 |
| S-306 | S-258 | Uploads in parts and a scan queue | 2 |
| S-307 | S-270 | Watch and News tabs read the v2 lists | 4 |
| S-308 | S-182 | Pilot limits switch: invitation only, at most 3 mandals | 5 |
| S-309 | S-276 | API reference served by the app | 5 |

## 5. Decisions the lead must record first

All go in `docs/decisions/WAVE9_DECISIONS.md`, marked lead-decided, not reviewed by the owner or counsel.

| # | Decision | Planner's suggestion |
|---|---|---|
| L1 | The story list | 38 stories. S-176, S-178, S-183 are outside the six epics. |
| L2 | New small stories | Add S-302 to S-309 (section 4). |
| L3 | S-270 | The tabs adopt v2 now. The real-encode proof stays in S-270, so it stays blocked. Do not close it by moving that proof to S-260. |
| L4 | S-256 deadline | 10 seconds, answer 503 with Retry-After, only on stores switched to MySQL. |
| L5 | S-268 cache headers | Scope export becomes private; issue media stays private; consultation audio compares against a list of tags. |
| L6 | S-179 cap counter | Which store holds it, given that the shared store stays on SQLite for the pilot. |
| L7 | S-271 left-out tests | Keep the three files out with their written reasons, or bring them in. Say which. |
| L8 | S-171 strict switch | A switch that refuses a production start with the placeholder contact. Off by default, so the live site keeps starting. |
| L9 | S-182 pilot limits | Invitation only; named mandals; a list longer than 3 is refused. Off by default. |
| L10 | S-276 API reference | Served by the app at one fixed address; say whether it is public or admin only. |
| L11 | Videos | A switch `E2E_VIDEO=1` in `playwright.config.ts` turns video on; videos go to a folder outside the repository (section 9). |
| L12 | Stores on SQLite | Content, history and shared stores stay on SQLite for the pilot (S-256). |

Not for the lead: ffmpeg, ClamAV, an image library (downloads); any account; any cost; anything sent out; anything legal.

## 6. Order of work

### Phase 0: setup (lead, before any developer starts)

1. Write `WAVE9_DECISIONS.md` with L1 to L12.
2. Add the new stories and hand out test-id blocks. **Corrected by the lead (L13): the highest id is E2E-501, not E2E-2501; blocks now run from E2E-502 (see the JSON file and the assignment files).**
3. Add the video switch to `playwright.config.ts`.
4. Read branch `claude/load-burst-reads`: another session may already hold work on the S-271 miss. **Done by the lead (L14): it holds nothing beyond the wave 8 merge.**
5. Create the five worktrees and give each developer its file list and the rules in section 2.

### Phase 1: foundations (10 stories, all five developers in parallel)

Nothing here depends on anything else.

| Developer | Stories |
|---|---|
| 1 | S-256 (deadline, rehearsal kit), S-273 (restore rehearsal, timers, age check) |
| 2 | S-260 (range requests), S-258 (uploads in parts, scan queue) |
| 3 | S-179 (shared mail cap, DNS check), S-174 (drills, real-service contract switch) |
| 4 | S-209 (undivided-state table), S-218 (review apply command), and the S-204 intake folder |
| 5 | S-171 (grievance contact) |
| Lead | S-204 (site reading, request letters) |

The lead merges, QA 3 runs the full check, then phase 2 starts.

### Phase 2: second round (12 stories)

| Developer | Stories | Depends on |
|---|---|---|
| 1 | S-268, and the list paging for S-277 | S-256 (the deadline changes how a slow replica behaves) |
| 2 | S-259, S-261, S-257 | S-258 for S-259; S-257 rule format for S-261 |
| 3 | S-172, S-173 | none |
| 4 | S-270, S-211 | S-260 (range requests) for S-270; S-209 for S-211 |
| 5 | S-170, S-181, S-182, S-276 | S-171 for S-170; S-273 for the restore part of S-276 |

### Phase 3: verification (1 story plus all QA work)

1. All three QA agents re-run their areas on the integration branch and record the videos. One heavy run at a time (section 10, risk 1).
2. S-271: developer 1 has found and fixed the burst-read cause. Then **every agent pauses** and the lead runs `npm run load:d7` three times. All three runs are recorded. The story is done only if every limit is met; otherwise it stays in progress with the numbers.
3. CI must be green on the integration branch.

### Phase 4: close-out (15 stories: 2 for the lead, 13 owner stories)

1. Lead: S-180 (gate text and reports refreshed, nothing ticked) and S-277 (checklist refreshed, unsigned).
2. Lead: tracker notes for all 38 stories, newest first, each naming what exists and the one thing missing. QA 3 checks them.
3. Lead: the hand-over list for you (section 12).

### What depends on what

```
S-204 ──> S-205 S-206 S-207 S-208 S-209 S-210 S-211 ──> S-213 S-214 S-215 S-216 S-217   (all need you first)
S-209 ──> S-211
S-218 ──> S-214
S-260 ──> S-270
S-258 ──> S-259          S-257 ──> S-261
S-256 ──> S-268 ──> S-271
S-273 ──> S-276
S-171 ──> S-170
S-256 S-257 S-258 S-268 S-271 S-273 S-276 ──> S-277
S-171 S-174 S-181 S-182 ──> S-180
S-169 ──> S-170 S-172 S-173 S-174 S-177 S-179 S-180   (real-world steps only; the preparation does not wait)
```

### What can run in parallel

* Within a phase, the five developers never wait on each other: their files do not overlap.
* Inside one developer's list the order matters only where the table above shows a dependency.
* Phases 1 and 2 could be merged for developers 3 and 5, whose phase 2 work has no code dependency. They are split only to keep each merge small.
* The load run (phase 3, step 2) runs alone.

## 7. How the five developers split the files

| Developer | Area | Files it alone edits |
|---|---|---|
| 1 | Data layer, cutover, backup, read speed | `server/data/**`, `deploy/mysql/**`, `scripts/cutover.ts`, `scripts/mysql-backup.ts`, `scripts/load/**`, `scripts/read-perf*.ts`, `tests/backend/**`, `tests/load/**`, `docs/backend/CUTOVER.md`, `READ_PERFORMANCE.md`; in phase 2 the list routes it pages and the consultation audio headers; `e2e/db-deadline.spec.ts`, `e2e/window.spec.ts`, `e2e/civic-moderation.spec.ts` |
| 2 | Media on the server | `server/media/**`, `server/civic/media/**`, `scripts/media-*.ts`, `tests/civic/media.*.test.ts`, `tests/media/**`, `docs/backend/MEDIA_STORAGE.md`, `e2e/media-upload.spec.ts`, `e2e/media-migrate.spec.ts`, `e2e/media-cost-report.spec.ts`, `e2e/video-pipeline.spec.ts` |
| 3 | Providers | `server/civic/providers/**`, `tests/civic/providers/**`, `docs/PROVIDERS.md`, `docs/decisions/S-62*`, `S-63*`, `S-64*`, `e2e/notify-email.spec.ts`, `e2e/civic-signup.spec.ts` |
| 4 | Panchayat section; media tabs in the browser | `pipeline/panchayat/**`, `scripts/panchayat-*.ts`, `src/components/analytics/Panchayat*.tsx`, `src/lib/panchayat*.ts`, `tests/pipeline/panchayat*.test.ts`, `e2e/panchayat.spec.ts`, `docs/PANCHAYAT_*.md`, `docs/data/panchayat-*`; for S-270 `src/components/media/**`, the media client under `src/api/`, `e2e/media-v2-tabs.spec.ts` |
| 5 | Compliance, gate, pilot, runbooks | `server/civic/households/notices/**`, the legal pages in `src/i18n/content.ts`, `server/civic/identity/**` (pilot limits only), `docs/compliance/**`, `docs/gate/**`, `docs/RED_TEAM_SCOPE.md`, `docs/RUNBOOK.md`, `scripts/pilot-skew.ts`, `scripts/api-reference.ts`, `tests/compliance/**`, `tests/gate/**`, `tests/pilot/**`, `e2e/privacy.spec.ts`, `e2e/pilot-limits.spec.ts`, `e2e/api-docs.spec.ts` |

**Lead only (shared files):** `docs/stories/tracker.json` and the files made from it, `docs/decisions/WAVE9_DECISIONS.md`, `package.json`, `playwright.config.ts`, `e2e/server-env.ts`, `.github/workflows/**`, `server/authz/table.ts`, the route inventory and the OpenAPI and response-shape files under `docs/backend/`, `docs/E2E_SCENARIOS.md`, `docs/RELEASE_GATE.md`, `docs/backend/EXIT_CHECKLIST.md`, the environment-variable documents that `npm run check:docs` reads, and `server/civic/providers/install.ts` if two developers need a line in it.

A developer who needs a change in a shared file writes it in the hand-back report (the new script line, the new route's access entry, the new setting and its description). The lead applies it at merge.

Two places need care:

* **Developer 1 and the routes it pages for S-277** (officer queue, people requests, videocast admin, my issues, lexicon changes). These files belong to nobody else in this wave. If developer 5's pilot limits turn out to need one of them, the lead moves the paging of that one list to the end of phase 2.
* **Developer 4 and `analyticsText.ts`.** The review-apply command writes this file. Only developer 4 edits it.

## 8. What the three QA agents cover

| QA | Covers | Extra duty |
|---|---|---|
| 1 | Developers 1 and 3: S-256, S-268, S-271, S-273, S-172, S-173, S-174, S-179, the S-277 paging | Re-runs the data and provider tests on SQLite and on MySQL 8.4. Checks that every real-service test reports "skipped", and that each drill record made here is headed SIMULATED or SYNTHETIC. |
| 2 | Developers 2 and 4: S-257 to S-261, S-270, the S-204 intake, S-209, S-211, S-213 to S-218 | Re-runs media, pipeline and panchayat tests, desktop and 375 px. Checks that no real result row, downloaded file or invented source entered `data/`. |
| 3 | Developer 5 and the lead: S-170, S-171, S-180, S-181, S-182, S-276, S-277 | The honesty audit after each phase: no story done without its tests; no gate box ticked; no owner, date, signature, approval or counsel text added; artefacts still DRAFT. Runs the full `npm run ci` on the integration branch after each merge round, the line-ending check, the tracker check, and keeps the video index. |

QA agents do not fix code. A failure goes back to the developer through the lead.

## 9. Browser tests and their videos

Browser tests live in `e2e/` (that is where `playwright.config.ts` looks), not `tests/e2e/`. Each title starts with its test id.

Videos: recorded with `E2E_VIDEO=1`, desktop Chrome, one worker, on the integration branch. They are stored outside the repository, in a folder the lead names in L11 (suggested: `C:\Users\subba\Workspace\publicpulse-wave9-videos\<qa>\<spec>\`). QA 3 keeps an index (file name, story, commit, size) in the hand-over report. No video shows real personal data.

| # | Story | Spec | What the video shows | QA |
|---|---|---|---|---|
| 1 | S-256 | `e2e/db-deadline.spec.ts` | Every database connection is held. A resident opening the issues list sees "service busy, try again" within about 10 seconds, not a hung page. The connections are freed and the list loads. | 1 |
| 2 | S-256 | `e2e/window.spec.ts` | During the read-only window a resident can read, but a new report is refused with a plain notice. After the window the report goes through. | 1 |
| 3 | S-268 | `e2e/civic-moderation.spec.ts` | A moderator takes an issue down; the public list no longer shows it; reopening the unchanged list is answered from the browser's cache. | 1 |
| 4 | S-179 | `e2e/notify-email.spec.ts` | A resident signs up by email, reads the code in the simulator mailbox and gets in. With the daily cap spent, the next sign-up shows "try again later". After a restart the cap still holds. | 1 |
| 5 | S-172 | `e2e/civic-signup.spec.ts` | A resident signs up by phone; the code arrives in the simulator inbox as a registered text; the resident gets in. Simulator only. | 1 |
| 6 | S-258 | `e2e/media-upload.spec.ts` | A resident uploads a photo: hidden while the scan is pending, shown once it passes. A file with the simulator's "infected" marker, and a file over the size cap, are each refused. | 2 |
| 7 | S-259 | `e2e/media-migrate.spec.ts` | A profile photo and an issue photo are shown; the files are moved to the stand-in store; the same pages show the same photos. | 2 |
| 8 | S-260 | `e2e/video-pipeline.spec.ts` | An admin uploads a clip with captions and cannot approve it; a second admin reads the captions and approves; the clip appears in the residents' list. Stand-in transcoder: no real encode and no real playback. | 2 |
| 9 | S-261 | `e2e/media-cost-report.spec.ts` | An admin opens the cost report: "prices not set", then with test prices the month's cost and a budget warning. Only if an admin screen exists; otherwise there is no video and the API test is the evidence. | 2 |
| 10 | S-270 | `e2e/media-v2-tabs.spec.ts` | A resident opens Watch, presses "load more" and gets the next page with no repeats; the same on News. | 2 |
| 11 | S-213 | `e2e/panchayat.spec.ts` | A panchayat page with its directory code and Telugu name; an unmatched unit listed as unmatched. Sample data. | 2 |
| 12 | S-214 | `e2e/panchayat.spec.ts` | State, district, mandal, panchayat; search by village; paging past 200 rows; phone width; Telugu. Sample data. | 2 |
| 13 | S-215 | `e2e/panchayat.spec.ts` | Unopposed share, turnout and reserved posts across cycles, each with source and change note. Sample data. | 2 |
| 14 | S-216 | `e2e/panchayat.spec.ts` | Backing-party counts only where stated, alphabetical, with the count of units where nothing is stated. Sample data. | 2 |
| 15 | S-217 | `e2e/panchayat.spec.ts` | From a constituency page to its mandals and panchayats; a shared mandal marked, not split; the "not loaded" state. Sample data. | 2 |
| 16 | S-218 | `e2e/panchayat.spec.ts` | The whole section by keyboard only, then in Telugu at phone width. Sample data. | 2 |
| 17 | S-171 | `e2e/privacy.spec.ts` | The privacy page and a sign-up notice in English and Telugu: "not yet appointed" with no contact set; the same test name and mailbox in both places once one is set. | 3 |
| 18 | S-182 | `e2e/pilot-limits.spec.ts` | With the pilot switch on: an invited resident in a pilot mandal signs up; a resident elsewhere, and one with no invitation, each see a plain refusal. | 3 |
| 19 | S-276 | `e2e/api-docs.spec.ts` | A visitor opens the API reference from the app, searches for a route and reads its description. | 3 |

Stories with no browser flow, and what stands as their evidence instead:

| Story | Evidence |
|---|---|
| S-271 | The three recorded load-run reports. |
| S-273 | The timed restore rehearsal log and the backup-age check output. |
| S-174 | The drill records, headed SIMULATED. |
| S-173 | The trial runner's test output against the simulator. |
| S-257 | The generated rule documents and their tests. |
| S-170, S-180, S-181, S-277 | Refreshed documents; the gate status output. |
| S-204, S-209, S-211 | Pipeline tests on the invented sample. |

## 10. Risks

1. **One busy laptop.** Nine agents share one Windows machine on which another project's containers already use many cores. Wave 8's load run missed by 42 ms for that reason, and a first MySQL run once failed on timeouts alone. Handling: one heavy run (Playwright, the MySQL suites, a rehearsal) at a time, booked through the lead; each agent uses its own port and its own throw-away database names; the S-271 load run happens with every agent paused. Agents may not stop the other project's containers. **If you can stop them for an hour, the load run is far more likely to be a fair test.** If the run still misses, S-271 stays open, and the wave closes no story from the original list.
2. **Pressure to call things done.** 37 of 38 stories cannot be closed by agents. The temptation is to mark a prepared story done, soften a criterion, or let a rehearsal on invented data read like real evidence. Handling: the new small stories give honest things to close; every rehearsal record is headed SIMULATED or SYNTHETIC; QA 3 audits tracker notes, the gate and the artefact status after each phase; no criterion changes without a written lead decision that you can overturn.
3. **Shared files, line endings and the live site.** The tracker, `package.json`, the access table and the API contract files are touched by almost every story; CRLF and LF files sit side by side; and the live site ships from `dev`. Handling: shared files are lead-only; whole-file diffs are rejected; every new guard and limit is off by default; nothing is deployed in this wave.

Smaller risks:

* **Things written without the real thing to test against.** The Google Cloud Storage rule format (S-257) and the DLT rules (S-172) are written from general knowledge. Each is marked "not proven until run against the real service".
* **The panchayat block.** 12 of the 14 Elections stories cannot move until S-204. Developer 4's panchayat work in this wave is small on purpose.
* **Simulators agreeing with themselves.** A simulator written by the same hands as the adapter proves little about the real vendor. The contract tests are built to run against the real service the day it exists.
* **Other sessions.** Other worktrees and branches exist on this machine (for example `claude/load-burst-reads`). The lead checks before starting work that may already be under way.
* **The stand-in "off-server" copy.** MinIO on the same laptop proves the scripts work. It does not make any backup off-server. The S-273 note must keep saying that losing the server loses the data.

## 11. Outside this wave

These three are open and in the S-169 to S-183 range, but their epics are not among the six:

| Story | Epic | Waits on |
|---|---|---|
| S-176 Polling-station lists | Geo data | The entity letterhead (S-169); you send the request. |
| S-178 Officer onboarding outreach | Identity | S-169, S-170 and S-179. |
| S-183 Official office-holder sources and Telugu review | Data | An official source and a native Telugu reviewer. |

Say so if you want them added.

## 12. What you must still do afterwards, in order

Ordered by how much each step unblocks and how little it needs from others.

1. **Read the decisions.** `docs/decisions/WAVE9_DECISIONS.md` and `WAVE8_DECISIONS.md`. Confirm or overturn each one.
2. **S-204.** Open sec.ap.gov.in and tsec.gov.in, read the reuse terms. Save the result files, or send the request letters yourself. Unblocks 12 stories.
3. **S-171.** Name the grievance officer and a mailbox someone watches.
4. **S-273.** Choose and create an off-server place for backups; put its key in the server secret file (never in chat). Until then, losing the server loses the data since the last copy held elsewhere.
5. **S-260, S-270, S-258.** Say yes or no to downloading ffmpeg, a ClamAV image and an image library.
6. **S-218.** Fill `docs/data/panchayat-telugu-review.csv`; do or arrange the screen-reader pass.
7. **S-276.** Name one on-call person.
8. **S-169.** Form the entity with counsel. Unblocks S-170, S-172, S-173, S-174, S-177, S-179, S-180.
9. **S-170.** Choose counsel and send the counsel package.
10. **S-257, S-261.** Create the storage and CDN accounts, approve the cost, supply prices and a budget.
11. **S-179.** Verify the sender in Brevo, add the DNS records, put the key on the server.
12. **S-172, S-173, S-174.** Gateway contract and DLT registration; number-intelligence vendor and consent; cloud account and role for the key service.
13. **S-256.** Once the off-server backup exists: approve two rehearsals on a copy of real data, sign both reports, choose the read-only window.
14. **S-268.** Provision the second database server and supply a day of its slow query log.
15. **S-259.** Approve the production move of files and the rollback window.
16. **S-181.** Choose independent reviewers and give them the pack.
17. **S-177, S-175.** Sign and send the consent request; arrange the linguist and recordings when the phone-call channel is wanted.
18. **S-182.** Decide what is deferred under the pilot profile; choose at most 3 mandals.
19. **S-180, S-277.** Name owners, dates and approvers for the 18 gate rows; say who signs the backend readiness review; sign when the criteria are met.
