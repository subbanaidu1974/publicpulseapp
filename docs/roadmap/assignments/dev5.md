# Developer 5: compliance, release gate, pilot limits, runbooks

Branch `claude/wave9-dev5`. Rules: `docs/roadmap/assignments/README.md`. Decisions that bind you: L8, L9, L10, L17. Test ids: E2E-592 to 621. Dev server port 3105.

## Files you alone edit
`server/civic/households/notices/**`, the legal-page strings in `src/i18n/content.ts` (only those; nobody else edits that file this wave), `server/civic/identity/**` (pilot limits only), `docs/compliance/**`, `docs/gate/**` **except** the 18 row folders' tick boxes and owner or date fields (never touch those), `docs/RED_TEAM_SCOPE.md`, `docs/RUNBOOK.md`, `docs/BREACH_RUNBOOK.md`, `docs/ASSISTED_RUNBOOK.md`, `scripts/pilot-skew.ts`, `scripts/api-reference.ts`, `tests/compliance/**`, `tests/gate/**`, `tests/pilot/**`, new `tests/docs/**`, `e2e/privacy.spec.ts`, `e2e/pilot-limits.spec.ts`, `e2e/api-docs.spec.ts`. For S-309 the small route that serves the page: a new file `server/api-docs.ts` is yours; tell the lead the one line that mounts it and the access entry. Not yours: `package.json`, `.env.example`, `server/authz/table.ts`, OpenAPI and route inventory files (lead; you only read them), `docs/RELEASE_GATE.md`, `docs/backend/EXIT_CHECKLIST.md`, the tracker.

## The hard lines for this role
No grievance officer, counsel, reviewer, approver, owner, date, signature or approval is invented, ever. Gate boxes stay unticked. Artefact status stays DRAFT in code and files. Placeholders stay placeholders. Nothing is sent to anyone. A document you refresh says what it was refreshed against (commit id).

## Phase 1

### 1. S-305 (new child story of S-171): the grievance contact from one setting
Build: the grievance contact (name, mailbox, postal address) comes from one setting and reaches every screen, notice and document that shows it. While it is the placeholder, screens say "not yet appointed" (English and Telugu) and show no address. A strict switch (L8: off by default) refuses a production start with the placeholder. A test finds every remaining copy of `grievance@example.invalid` across `src/`, `server/`, `docs/` and `data/` and fails on any copy outside a short allowed list that you write down with a reason for each entry (the counsel package attachments are copies of source files: they follow `docs/compliance/` sources).
Acceptance: as in S-305 in the tracker.
Tests (ids on S-305): `@E2E-592` one setting reaches the notices; `@E2E-593` "not yet appointed" with no contact, in both languages; `@E2E-594` strict switch refuses a production start; `@E2E-595` leftover scan with the allowed list; `@E2E-596` browser test in `e2e/privacy.spec.ts`.
Video (QA 3): a visitor opens the privacy page and a sign-up notice in English and Telugu: with no contact set the page says "not yet appointed"; with a test contact set (a plainly fake name and an `example.org` mailbox), the same name and mailbox show in both places.
Parent S-171 stays blocked: the owner must name a real officer and a mailbox someone watches.

## Phase 2 (starts when the lead says), in this order

### 2. S-170 (parent, stays blocked): refresh the counsel package
Build: refresh `docs/compliance/counsel-package/` so each attachment matches the current build (email accounts, media uploads, the video switch, the mail vendor as a processor). Add the counsel questions opened in waves 5 to 8: media and audio retention (D4), where personal files are held (D5), the news-report facts licence, backups that still hold erased files. A test fails when an attachment differs from its source file. A short "when the memo arrives" procedure: where the approved English and Telugu text goes, which tests to run, which gate rows it supports. Do not write any text as if counsel had approved it.
Tests: `@E2E-606` attachments equal their sources; `@E2E-607` new questions present; `@E2E-608` the package still says DRAFT and "not sent"; `@E2E-609` spare.

### 3. S-308 (new child story of S-182): pilot limits switch
Build per L9, off by default. First look at `server/civic/identity/service.ts` and the household invitation code: if an existing invitation fits sign-up, reuse it; otherwise a file of keyed hashes kept outside git, named by a setting. Send the lead one message with your choice before you build the mechanism. A setting naming more than 3 mandals is refused at start. A refusal gives a plain notice in English and Telugu. Do not edit `server/data/**` (developer 1) or add a database table; if you need one, ask the lead.
Tests (ids on S-308): `@E2E-597` switch off changes nothing; `@E2E-598` invited resident in a named mandal signs up; `@E2E-599` more than 3 mandals refused; `@E2E-600` another mandal or no invitation refused; `@E2E-601` browser test `e2e/pilot-limits.spec.ts`.
Video (QA 3): with the pilot switch on: a resident with an invitation in a pilot mandal signs up; a resident in another mandal, and one with no invitation, each see a plain refusal.
Then the dry run (parent S-182, stays blocked): invented participants through sign-up, one survey and `npm run pilot:skew`; the report is headed SIMULATED, saved under `docs/gate/evidence/` with that word in its file name, and never filed as gate row 3 evidence. Tests: `@E2E-612`, `@E2E-613`.

### 4. S-181 (parent, stays blocked): refresh the review pack
Build: refresh `docs/gate/evidence/crypto-review-pack.md` and `docs/RED_TEAM_SCOPE.md` to the current build (short-lived credentials, mail adapter, media encryption, database TLS, secret files), each file listed with its commit hash. Re-run the internal self-assessment; head it INTERNAL, NOT INDEPENDENT; never file it as gate row 2 evidence.
Tests: `@E2E-610` pack lists the files with hashes; `@E2E-611` the self-assessment heading is present.

### 5. S-309 (new child story of S-276): the API reference at /api-docs
Build per L10: a page and the specification beside it, public and read-only, generated from the checked-in OpenAPI and route inventory files (`scripts/api-reference.ts` exists; check what it produces), behind a setting that is off by default. With the setting off the address is not served.
Tests (ids on S-309): `@E2E-602` reference served and lists the routes; `@E2E-603` the page and the inventory agree; `@E2E-605` off by default; `@E2E-604` browser test `e2e/api-docs.spec.ts`.
Video (QA 3): a visitor opens the API reference from the app, searches for a route and reads its description.
Send the lead: the mount line, the access entry (public, read) and the setting with its description.

### 6. S-276 (parent, stays blocked): walk the runbooks
Build: walk every runbook command against the local rehearsal setup (`docs/RUNBOOK.md`, `docs/BREACH_RUNBOOK.md`, backend runbooks); mark each step "run locally on <date> at <commit>" or "not rehearsed". The on-call name lives in one place and is still a placeholder. Developer 1 supplies the restore rehearsal (S-273) first; for the restore part wait for it or mark it "not rehearsed".
Tests: `@E2E-614` every runbook step is marked; `@E2E-615` the on-call name comes from one place and is a placeholder; `@E2E-616`, `@E2E-617` spare.

## Untouched
`docs/gate/pilot-profile.json` stays `enabled: false`. Do not edit the tracker, the gate tick boxes or the owner's decisions files. `@E2E-618` to `@E2E-621` are spare.
