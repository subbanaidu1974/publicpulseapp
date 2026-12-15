# Wave 9 decisions

Date: 2026-12-15. Every entry below is **lead-decided under the owner's delegation** of product and design questions. **None of them has been reviewed by the owner or by counsel**, and each can be overturned by either. Nothing here approves a download, an account, spending, a message sent outside the machine, or any legal text. Entries L1 to L12 are the ones the planner listed in `docs/roadmap/WAVE9_ROADMAP.md` section 5; L13 onward were added by the lead.

## L1. The story list
38 open stories in the six epics Backend, Elections, Compliance, Organisation, Providers and Release. S-176 (Geo data), S-178 (Identity) and S-183 (Data) are open but outside the six epics and stay outside this wave.

Reason: the owner named the six epics. Adding three stories from other epics would widen the wave without a request.

## L2. New small stories S-302 to S-309
Add eight child stories, one per buildable piece of a blocked parent (table in the roadmap, section 4). Each is closed only when its own tests exist and pass. The parent keeps its status and its note of what is missing.

Reason: a parent that waits on a real-world step cannot be closed, but code that is built and tested should be visible as done. The children make progress countable without bending any parent criterion.

## L3. S-270 and the Watch and News tabs
The tabs adopt the v2 lists now (S-307). The proof that renditions and posters work on a real encode stays in S-270, which stays blocked. It is not moved to S-260.

Reason: moving the proof would let S-270 close without the thing it names.

## L4. Database connection wait deadline (S-302, part of S-256)
* Deadline: 10 seconds (setting, so it can be changed; 0 turns it off).
* A request that waits longer is answered 503 with a `Retry-After` header and the plain notice "service busy, try again".
* It applies only to stores switched to MySQL. A store on SQLite is not touched.

Reason: wave 8 D7 made it a precondition of any MySQL switch. Because it only applies to MySQL-backed stores and the live site uses none, it changes nothing there, which keeps the "new limits off for the live site" rule.

## L5. Cache headers left open since wave 1 (S-268)
* The scope export is `Cache-Control: private`.
* Issue media stays `private`.
* The consultation audio `If-None-Match` check compares against a list of tags (and `*`), not a single value, per HTTP.

Reason: the first two are personal or scoped content that a shared cache must not hold. The third is a correctness fix of the HTTP rule, with no change for a client sending one tag.

## L6. Daily mail cap counter (S-304, part of S-179)
**The plan's premise was wrong, and this is corrected here.** The shared counter already exists: S-264 built `server/shared/rateStore.ts`, and the Brevo adapter already asks it in addition to its own count when `CIVIC_RATE_STORE` is not `memory`. What is missing is proof and a safe pilot setting. So S-304 is:
* a test that the cap holds across a restart (two adapter instances on one shared database file) and across two servers;
* a test that when the shared store cannot answer, this server's own counter still decides;
* the pilot setting recorded in the deploy documents: `CIVIC_RATE_STORE=mysql` pointing at the shared operations store, which for the pilot is the SQLite file (see L12).
* No default is changed: unset still means memory.

Reason: building a second counter would duplicate S-264 and add a path to keep correct.

## L7. The three test files left out of the MySQL application run (S-271)
Keep all three out, with the written reasons already in `tests/civic/mysqlapp/excluded.ts`. Each one tests something that is SQLite-only by nature (the start-up audit switch, SQLite's own query plan) or has its own MySQL half (`jobs.lease`).

Reason: running them on MySQL would test a different thing or fail for a reason that is not a bug.

## L8. Grievance contact strict switch (S-305, part of S-171)
A setting, off by default, makes a production start refuse to run while the grievance contact is still the placeholder. While the contact is the placeholder, screens say "not yet appointed" and show no address.

Reason: off by default so the live staging site, which ships from `dev` and has no officer yet, keeps starting. The owner turns it on when a real officer is named.

## L9. Pilot limits (S-308, part of S-182)
One switch, off by default. When on: sign-up only with an invitation, only in named mandals, and a setting naming more than 3 mandals is refused at start. The invitation mechanism is whatever the existing identity code already offers if it fits; otherwise a file of keyed hashes kept outside git. Developer 5 reports which before building (L16).

Reason: the pilot profile in `docs/gate/pilot-profile.json` already says "at most 3 mandals, invited participants only". This turns the words into a check without changing anything while the switch is off.

## L10. API reference (S-309, part of S-276)
Served by the app at the fixed address `/api-docs` (page) with the specification beside it, **public and read-only**, generated from the checked-in OpenAPI and route inventory files. Behind a setting that is **off by default**, switched on in the Playwright run.

Reason: the repository is where the routes are described already; the page exposes no secret. Off by default keeps the live site's route list unchanged until the owner chooses.

## L11. Videos of browser tests
`playwright.config.ts` has an `E2E_VIDEO=1` switch (off by default). With it on, every test records video. Videos go to the folder named by `E2E_VIDEO_DIR`, which must be outside the repository (the config refuses a folder inside it); default `%TEMP%\publicpulse-e2e-video`. Suggested layout for the wave: `C:\Users\subba\Workspace\publicpulse-wave9-videos\<qa>\<spec>\`. Playwright empties its output folder at the start of a run, so each spec is recorded into its own folder.

Reason: videos are large and can show test data; they are evidence for the owner, not source.

## L12. Content, history and shared stores stay on SQLite for the pilot (S-256)
Identity, issues, survey and audit are the stores switched to MySQL. The content, history and shared (rate, operations) stores stay on SQLite for the pilot.

Reason: they hold rebuildable or low-value data, and switching them adds rehearsals without reducing a risk the pilot has. Revisit before launch (wave 8 D1).

## L13. Test id numbering (plan correction)
The plan said the highest browser or unit test id in the tracker was `E2E-2501`. **It is E2E-501.** The ids in the plan (E2E-2510 and up) were free but would have left a gap of two thousand. The blocks are renumbered from E2E-502 and listed in each assignment file: dev1 502 to 521, dev2 522 to 551, dev3 552 to 571, dev4 572 to 591, dev5 592 to 621, lead 622 to 641. Ids are used for Vitest tests as well as Playwright (the tracker finds the tag `@E2E-nnn` in either).

## L14. Branches `claude/load-burst-reads` and `claude/d7-burst-reads`
Both point at the same commit as the wave 8 merge (`c24aa8a`) and hold no work beyond it. S-271 starts from nothing already done.

## L15. Order of S-271 and the load run
The load run (`npm run load:d7`, three times) happens only after the owner says the other load test on this machine has finished, with every agent paused, and the lead runs it. The targets of wave 8 D7 are unchanged.

## L16. How a developer gets a change into a shared file
A developer never edits a lead-only file (`tracker.json`, `package.json`, `server/authz/table.ts`, OpenAPI and route inventory files, `.env.example`, `docs/E2E_SCENARIOS.md`, `playwright.config.ts`, `.github/workflows/**`). The developer sends the lead one message with the exact line to add (script entry, route access entry, setting and its description, test ids used) and carries on. The lead applies it on the integration branch within the phase. If a developer's own tests cannot pass without the line, the developer says so and the lead applies it first.

Reason: those files are touched by every story; one writer keeps them consistent and keeps line endings right.

## L17. Honesty wording for every artefact this wave makes
Anything produced by a rehearsal, dry run or simulator carries one of the words SIMULATED, SYNTHETIC or SAMPLE in its first heading and in its file name or record header. A drill record, rehearsal report or trial report without it is rejected by QA 3. Real-service tests report "skipped" when the service is absent, never "passed".

## L18. S-305 may edit five files outside the list in dev5's assignment
Lead-decided, not reviewed by the owner or counsel. The grievance contact has to be changed where it is shown and where the household flow refuses a missing one, so dev5 may edit: `server/civic/households/routes.ts`, `server/civic/guards.ts` (one line for the strict switch), `src/components/civic/GrievanceContact.tsx` with `civicText.ts`, `src/components/pages/LegalPages.tsx`, and one assertion in `tests/civic/households.test.ts`. New settings, all off or empty by default: `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `GRIEVANCE_OFFICER_ADDRESS`, `GRIEVANCE_CONTACT_STRICT`. dev5 keeps the CRLF endings of those files, lists the five files in its hand-back and sends the setting descriptions for `.env.example`, which the lead adds. Recorded by the session owner's main thread because the lead's session was resumed inside dev5's worktree and could not write here.

## L19. S-302 may touch `server/security.ts` and `server/api.ts`
Lead-decided, not reviewed by the owner or counsel. dev1 may commit two small edits to `server/security.ts` and `server/api.ts` on `claude/wave9-dev1` (in a separate commit) so the database wait deadline can answer 503. New setting `PP_DB_CONNECT_WAIT_SECONDS`: default 10, 0 turns it off, applies to MySQL-backed stores only, so the live site (which uses none) is unchanged. The lead adds it to `.env.example` and the settings docs at merge. Recorded by the main thread because the lead's session was resumed inside a developer's worktree.

## L20. dev3's shared-file lines, applied by the lead at merge
Lead-decided, not reviewed by the owner or counsel. Accepted for S-179 and S-174: package.json scripts `mail:dns-check` (tsx server/civic/providers/tools/mailDnsCheck.ts), `mail:deliverability` (same folder, mailDeliverability.ts) and `keys:drill` (keyDrill.ts); the setting `CIVIC_KMS_CONTRACT_REAL` in `.env.example`, off by default; release-gate row 4 text refreshed to say rotation and break-glass are built and a SIMULATED drill record exists, while the real drill is still missing (the gate stays 0 of 18). None of these commands is run against a real service.

## L21. Pilot limits for S-308 (dev5)
Lead-decided, not reviewed by the owner or counsel. A keyed-hash invitation file outside git; settings `PILOT_LIMITS_ENABLED`, `PILOT_MANDALS` and `PILOT_INVITES_FILE`, all off or unset by default, so the live site is unchanged; sign-up answers 403 `pilot_closed` on `/signup/request` and `/signup/email/request` only while the limits are on; `assertPilotLimits()` in `server/civic/guards.ts`; one-line edits to `SignUpFlow.tsx` and `civicText.ts`. The lead adds the three settings to `.env.example` and the OpenAPI and route-inventory lines for the 403 answer at merge. Dry runs are labelled SIMULATED.

## L22. Media: uploads in parts, scan queue, abort route (dev2; S-303, S-306, S-257, S-259, S-260, S-261)
Lead-decided, not reviewed by the owner or counsel.
* `POST /api/v1/civic/media/uploads/:uploadId/abort` is a member route, uploader only, same access class as `.../complete`. It answers 409 `not_abortable` for an upload already completed.
* With `MEDIA_SCAN_QUEUE=1` the request that completes an upload answers **202** `{media_id, state:"scanning"}`; the file stays hidden until the queue marks it clean. Off by default: the old 200 answer is unchanged. A scan that cannot run is retried (`MEDIA_SCAN_MAX_ATTEMPTS`, default 5, 1 to 20) and then fails closed (file hidden).
* `MEDIA_MULTIPART_UPLOADS=1` (S3 stores only, off by default) adds a `multipart` block to the upload ticket and the codes `parts_invalid` (400) and `parts_not_joined` (409).
* `MEDIA_SCANNER=simulated` is a test stand-in that is **refused in production**; it is not a virus scanner. `MEDIA_SCANNER_SIM_DELAY_MS` is for tests only.
* The length of the rollback window for moving existing files (S-259) is left blank in the run sheet for the owner to decide. The Google Cloud Storage lifecycle rules (S-257) are written from general knowledge and are unproven until run on a real bucket. The price file has every price blank.

## L23. Panchayat tools (dev4; S-209, S-211, S-218, S-204, S-307)
Lead-decided, not reviewed by the owner or counsel.
* The review-apply command refuses a review file with an empty "Reviewer's Telugu" row unless told `--partial`; a string is never changed without a reviewer's text. (This replaces the earlier wording "leave empty if the draft is right".)
* The undivided-state table places a 2013 or 2014 unit in AP or Telangana only from directory data already in the repository; anything it cannot derive is listed as unresolved, never guessed.
* The intake command, on a real import, files the owner's approval into `data/reference/panchayat/approved-sources.json` (empty until the owner adds one) and then hands over to the existing import; a file with no approval or a changed hash is refused. The shipped approval template is blank.
* The Watch and News tabs (S-307) keep their ETags in memory only, not in browser storage; a revisit in the same page session is answered 304.

## L24. Changes made by QA 2 and the CI step for the media tabs
Lead-decided, not reviewed by the owner.
* The video admin screen (`VideosAdmin`) gets an authenticator-code field, because saving captions needs the second factor and the screen had no way to give it (a real gap found while recording E2E-545). A `src` change, nothing else on the screen moved.
* The Watch and News v2 browser spec (E2E-572 to 575) skips on the development server and runs in CI against the production build (`E2E_BUILT=1`, a new step in `.github/workflows/ci.yml`, read by the CI gate as the fifth report). QA 2 ran it against a built bundle.

