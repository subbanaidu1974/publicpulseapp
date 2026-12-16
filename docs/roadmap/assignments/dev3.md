# Developer 3: providers (SMS, mail, number intelligence, keys)

Branch `claude/wave9-dev3`. Rules: `docs/roadmap/assignments/README.md`. Decisions that bind you: L6, L12, L17. Test ids: E2E-552 to 571. Dev server port 3103.

## Files you alone edit
`server/civic/providers/**`, `tests/civic/providers/**`, `docs/PROVIDERS.md`, `docs/decisions/S-62-*`, `S-63-*`, `S-64-*`, `e2e/notify-email.spec.ts`, `e2e/civic-signup.spec.ts`, new files under `docs/providers/**` and `docs/compliance/` only for the two drafts named in item 6 (create them under `docs/providers/`). `server/civic/providers/install.ts` is yours too. Not yours: `server/shared/rateStore.ts` (read it; if S-304 needs a change, ask the lead), `package.json`, `.env.example`, access table, OpenAPI files.

## Never
Never call a real vendor, DNS server, key service or SMS gateway. Never run the deliverability command. Every record you generate here is headed SIMULATED. Real-service tests say "skipped" when their switch is absent, never "passed".

## Phase 1, in this order

### 1. S-304 (new child story of S-179): the daily mail cap holds
The plan assumed there was no shared counter. There is one (L6): `server/shared/rateStore.ts` (S-264), and `server/civic/providers/mailbrevo.ts` already asks it in addition to its own count when `CIVIC_RATE_STORE` is not `memory`. Read both first.
Build: tests and, only if a test proves a hole, the fix. Record the pilot setting (`CIVIC_RATE_STORE=mysql` pointing at the shared operations store, which is the SQLite file for the pilot) in `docs/PROVIDERS.md`. No default changes.
Acceptance: tests show the cap holds across a restart (two adapter instances on one shared database file) and across two servers, that this server's own counter decides when the shared store cannot answer, and that a refused send gives the resident the "try again later" message.
Tests (ids on S-304): `@E2E-552` restart; `@E2E-553` two servers; `@E2E-554` shared store unavailable falls back to the local count; `@E2E-555` browser test in `e2e/notify-email.spec.ts`.
Video (QA 1): a resident signs up by email, reads the code in the simulator mailbox and gets in; with the daily cap spent the next sign-up shows "try again later". The restart is shown by the unit test, not the video, unless you can restart your own server safely in the spec (`e2e/own-server.ts` shows how); if you can, add it.

### 2. S-179 (parent, stays blocked): DNS check and deliverability command
Build: a command that checks SPF, DKIM and DMARC for a domain, tested with a stand-in resolver; a deliverability test command that sends only to addresses the owner supplies and only with the real key and an explicit flag. Agents never run it.
Tests: `@E2E-556` DNS check against the stand-in resolver (good, missing, malformed records); `@E2E-557` the deliverability command refuses without the flag, the key or an address list.

### 3. S-174 (parent, stays blocked): key service contract switch and drills
Build: the existing key contract tests run against a real key service when a switch and the role settings are present, and say "skipped" otherwise. A drill command for rotation and for break-glass, run now against the local fake key service; its record is headed SIMULATED. Policy templates for the owner (a role limited to encrypt and decrypt on one key, and the trust policy), marked templates, nothing applied. Tell the lead that release-gate row 4 text is out of date (it says rotation and break-glass are not built); you do not edit the gate files.
Tests: `@E2E-558` contract switch (skipped without it); `@E2E-559` rotation drill record; `@E2E-560` break-glass drill record; `@E2E-561` templates parse and name one key only.

## Phase 2 (starts when the lead says), in this order

### 4. S-172 (parent, stays blocked): SMS register and strict simulator
Build: a register of every SMS text the app can send, with its variables, in one file; a test that every send path uses a registered text (so the DLT list the owner files matches the code exactly); a strict mode in the gateway simulator that rejects an unregistered text or sender id as a real DLT gateway would; a handset run sheet (4 carriers by each code flow) as a CSV with result columns empty. Write DLT rules from general knowledge and mark them "check against the chosen gateway's own documents".
Tests: `@E2E-562` register is complete; `@E2E-563` every send path uses it; `@E2E-564` strict simulator rejects unregistered; `@E2E-565` run sheet has empty results; `@E2E-566` browser test in `e2e/civic-signup.spec.ts`.
Video (QA 1): a resident signs up with a phone number; the code arrives in the strict simulator inbox as a registered text; the resident enters it and reaches the app. Simulator only, no real SMS.

### 5. S-173 (parent, stays blocked): number-intelligence trial runner
Build: vendor field mapping moved into a checked configuration file, tested against the existing vendor simulator; a trial runner that reads consented test numbers from a file kept outside git, writes a report with counts only (no numbers), and refuses a real endpoint unless a consent record is named. No real numbers anywhere in the repo or in tests (use obviously invented numbers).
Tests: `@E2E-567` mapping file checked; `@E2E-568` report has counts only; `@E2E-569` refuses a real endpoint without a consent record.

### 6. Two drafts for the owner
`docs/providers/NUMBER_INTEL_CONSENT_FORM.DRAFT.md` (a draft consent form for test-number owners) and `docs/providers/NUMBER_INTEL_DPA_POINTS.DRAFT.md` (data-processing agreement points). Both headed "DRAFT, not reviewed by counsel, not approved". Tests: `@E2E-570` both carry that heading; `@E2E-571` spare.

## Untouched
No real vendor name chosen. No key, token or credential anywhere. Do not edit the tracker, the gate files, or `docs/decisions/S-152-*`.
