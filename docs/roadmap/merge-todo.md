# Lead-only lines to apply at merge (wave 9)

Collected by the main thread from developer hand-backs. Each is already decided (see WAVE9_DECISIONS.md).

- [x] .env.example: GRIEVANCE_OFFICER_NAME, GRIEVANCE_OFFICER_EMAIL, GRIEVANCE_OFFICER_ADDRESS, GRIEVANCE_CONTACT_STRICT (dev5, L18; all off or empty by default)
- [x] .env.example and settings docs: PP_DB_CONNECT_WAIT_SECONDS (dev1, L19; default 10, 0 = off, MySQL stores only)
- [x] package.json scripts: mail:dns-check, mail:deliverability, keys:drill (dev3, L20)
- [x] .env.example: CIVIC_KMS_CONTRACT_REAL (dev3, L20; off by default)
- [x] docs/RELEASE_GATE.md row 4 text (dev3, L20)
- [x] .env.example: PILOT_LIMITS_ENABLED, PILOT_MANDALS, PILOT_INVITES_FILE (dev5, L21)
- [x] OpenAPI and route-inventory lines for the 403 pilot_closed answer on /signup/request and /signup/email/request (dev5, L21)
- [x] package.json scripts (optional): panchayat:apply, panchayat:intake, panchayat:undivided, panchayat:checksheet (dev4)
- [x] docs/PANCHAYAT_DATA.md: document intake and apply; reword "leave empty if the draft is right" (apply refuses empty rows without --partial) (dev4)
- [x] Tracker test ids: S-209 E2E-576..579; S-218 E2E-582..586; S-204 E2E-587..589; S-211 E2E-580,581 (dev4)
- [x] docs/E2E_SCENARIOS.md: rows for e2e/media-v2-tabs.spec.ts and E2E-586 in e2e/panchayat.spec.ts (dev4)
- [x] QA: run e2e/media-v2-tabs.spec.ts, e2e/panchayat.spec.ts, e2e/news-tiles.spec.ts with videos once the machine is free; check src/lib coverage threshold for panchayatUndivided.ts (dev4)
- [x] package.json script: intel:trial (tsx server/civic/providers/tools/intelTrial.ts) (dev3)
- [x] Tracker ids: S-179 E2E-556,557; S-174 E2E-558..561; S-172 E2E-562..566; S-173 E2E-567..570. Do NOT count E2E-558 passed from the switch test alone (the real contract run under it is skipped). E2E-571 spare (dev3)
- [x] docs/E2E_SCENARIOS.md rows for E2E-555 (notify-email.spec.ts) and E2E-566 (civic-signup.spec.ts) (dev3)
- [x] QA: run E2E-555 and E2E-566 with videos once the machine is free (dev3)
- [x] .env.example: API_DOCS_ENABLED (dev5; off by default). Run `npm run check:docs`, which fails until all dev5 settings are in
- [x] server.ts: `import { apiDocsRouter } from "./server/api-docs";` and `app.use("/api-docs", apiDocsRouter());` before `app.use(api)` and the SPA fallback (dev5, S-309); needed for E2E-604
- [x] Dockerfile final stage: COPY docs/backend (the /api-docs page answers 503 in the image without it) (dev5)
- [x] OpenAPI + route inventory: grievance-officer response shape, notices carry grievance:{appointed}, 403 pilot_closed reasons no_invitation|other_mandal (dev5)
- [x] Tracker ids to add: S-305 E2E-592..596; S-308 E2E-597..601, 612, 613; S-170 E2E-606..608; S-181 E2E-610, 611; S-309 E2E-602..605; S-276 E2E-614, 615 (dev5)
- [x] QA: run e2e/privacy.spec.ts -g E2E-596 (server without GRIEVANCE_OFFICER_*), e2e/pilot-limits.spec.ts, e2e/api-docs.spec.ts with videos (dev5)
- [x] Native Telugu review needed for: notices, src/i18n/content.ts, civicText.ts (dev5, machine-written)
- [x] .env.example (dev2, all off or unset by default): MEDIA_SCAN_QUEUE, MEDIA_SCAN_MAX_ATTEMPTS (default 5, 1 to 20), MEDIA_MULTIPART_UPLOADS (S3 only), MEDIA_SCANNER=simulated (refused in production), MEDIA_SCANNER_SIM_DELAY_MS
- [x] server/authz/table.ts + route inventory: POST /api/v1/civic/media/uploads/:uploadId/abort (signed-in owner, same access as complete) (dev2)
- [x] OpenAPI: complete may answer 202 {media_id,state:"scanning"}; optional body {parts:[{number,etag}]}; ticket may carry multipart{part_size,part_count,parts[],expires_at}; GET /:id gains reason and message; new codes parts_invalid, parts_not_joined, not_abortable (dev2)
- [x] Tracker ids 522..531 and 544..546 onto S-303, S-306, S-260 as the assignment lists; docs/E2E_SCENARIOS.md rows (dev2)
- [x] .env.example and settings docs: PP_DB_CONNECT_WAIT_SECONDS=10 "seconds a call may wait for a free MySQL connection before the request is answered 503 Retry-After 'service busy, try again'; 0 = off; MySQL stores only" (dev1)
- [x] tests/contract/caching.test.ts line 31: "GET /civic/scope/export": "private, max-age=300" (dev1, S-268)
- [x] OpenAPI: optional next_cursor on officer queue, people admin requests, videocast admin, /issues/mine, lexicon changes (dev1, S-277); confirm mhub_* and vcast_* belong in STORE_TABLES identity list in server/civic/core/stores.ts
- [x] Tracker: S-277 drop the "not paged" note; ids E2E-502..507 and 510..517, 520, 521 per assignment (dev1)
- [x] When the machine is free: Playwright E2E-504, 507, 513 (PORT=3101 + video), pitr rehearsal record, E2E-515 own MinIO, large SYNTHETIC window rehearsal, replica lag run (dev1)
- [x] Possible conflict: dev1 (stores.ts, paging) and dev5 (pilot limits, guards.ts): check at merge

Lead notes 2026-12-15: dev1/3/4/5 lines applied on claude/wave9-integration. Open and left on purpose: dev2 lines (not merged), QA and browser-spec runs, native Telugu review. The 403 pilot_closed answer and notice fields are not in the recorded shapes (no scenario exercises them); the contract files are generated from routes, so no OpenAPI line was added by hand. mhub_* and vcast_* belong in the identity list (the repos use identityDb()). Possible dev1/dev5 conflict in guards.ts or stores.ts: none, merged and full vitest passes.

Lead notes 2026-12-15 (final): dev2 lines applied; QA browser runs done (see C:\Users\subba\Videos\publicpulse-wave9\INDEX.md); the native Telugu review and the CI run of the Watch and News spec against the production build are still open and are not ticked as done by anyone but their owners; ticks above mean the line was applied or the run was made.
