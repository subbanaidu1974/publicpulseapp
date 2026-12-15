# Developer 4: panchayat section and the media tabs in the browser

Branch `claude/wave9-dev4`. Rules: `docs/roadmap/assignments/README.md`. Decisions that bind you: L3, L17. Test ids: E2E-572 to 591. Dev server port 3104.

## Files you alone edit
`pipeline/panchayat/**`, `scripts/panchayat-*.ts`, `src/components/analytics/Panchayat*.tsx`, `src/components/analytics/analyticsText.ts` (you alone: the review-apply command writes it), `src/lib/panchayat*.ts`, `tests/pipeline/panchayat*.test.ts`, `tests/tracker/panchayat*.test.ts`, `e2e/panchayat.spec.ts`, `e2e/fixtures/panchayat/**`, `docs/PANCHAYAT_*.md` **except** `docs/PANCHAYAT_DATA.md` and `docs/PANCHAYAT_PERMISSION_REQUESTS.md` (the lead edits those for S-204), `docs/data/panchayat-*`, and an intake folder `data/panchayat-intake/` (with a README and an approval template; the folder's contents are never committed except the README and the template).
For S-270: `src/components/media/**`, `src/api/mediahub.ts` (and a new `src/api/mediaV2.ts` if you prefer), `e2e/media-v2-tabs.spec.ts`. Not yours: `server/**` (the v2 list routes already exist; if one is missing something, tell the lead), `package.json`, `.env.example`, the tracker.

## Data rules
`data/` receives no real result row, no downloaded file and no invented source entry. The panchayat fixtures are the invented sample (`e2e/fixtures/panchayat/`); every screen built on it says "sample". Telugu you write is a machine draft, labelled so, added to the review pack.

## Phase 1, in this order

### 1. S-209 (parent, stays blocked): the undivided-state table
Build: a table that places each 2013 unit of undivided Andhra Pradesh in today's Andhra Pradesh or Telangana, built only from directory data already in the repository (LGD and mandal files under `data/`). Anything that cannot be derived is listed as unresolved, never guessed. The comparability note in English and Telugu (Telugu is a machine draft, added to the review pack). Tests on the invented sample.
Tests: `@E2E-576` table derived only from repository data; `@E2E-577` unresolved units listed and counted; `@E2E-578` comparability note present in both languages; `@E2E-579` no unit placed without a derivation.

### 2. S-218 (parent, stays blocked): review-apply command and check sheet
Build: a command that applies the returned review file (`docs/data/panchayat-telugu-review.csv`) to the app text; it refuses a file with empty rows unless told to apply a part, and a test covers it; regenerate the review pack so it includes the new S-209 strings; a screen-reader check sheet for a person to fill in (steps per screen, result columns empty).
Tests: `@E2E-582` apply command applies filled rows; `@E2E-583` refuses empty rows without the partial flag; `@E2E-584` pack includes S-209 strings; `@E2E-585` check sheet has empty result columns; `@E2E-586` browser test in `e2e/panchayat.spec.ts`.
Video (QA 2): the whole panchayat section used with the keyboard only, then in Telugu at phone width, then the "not loaded" state; sample data, every screen says so.

### 3. S-204 intake folder (the lead does the site reading and letters)
Build: an intake folder and an approval template so that a file the owner saves is imported with one command, and a file with no approval is refused. Reuse `scripts/panchayat-import.ts`. The approval template is blank: no entry is filled in, no source is named by you.
Tests: `@E2E-587` import with an approval; `@E2E-588` refusal without; `@E2E-589` refusal when the approval names a different file hash.

## Phase 2 (starts when the lead says), in this order

### 4. S-307 (new child story of S-270): Watch and News tabs on the v2 lists
Build: the Watch and News tabs read the v2 lists: "load more" by cursor, and a revisit answered with 304. Posters and renditions are shown when present and left out without an error when absent. Read `server/civic/mediahub/**` and the S-270 tracker note to see the v2 shapes; do not change the server.
Acceptance and tests (ids on S-307): `@E2E-572` load more pages with no repeats; `@E2E-573` a revisit is answered 304; `@E2E-574` a missing poster or rendition is left out; `@E2E-575` browser test `e2e/media-v2-tabs.spec.ts`.
Video (QA 2): a resident opens Watch, presses "load more" and gets the next page with no repeats; the same on News; going back shows the lists again without a second download. Also give the lead the response shapes you rely on.
Parent S-270 stays blocked: a real encode is needed to check renditions and posters (L3).

### 5. S-211 (parent, stays blocked)
Build: reuse the S-209 table for the 2014 MPTC and ZPTC round, with the comparability note; tests on the invented sample.
Tests: `@E2E-580` and `@E2E-581`.

## Already built, only re-run by QA 2
S-213 to S-217 are built on the sample in `e2e/panchayat.spec.ts` with their own existing test ids. You do not rewrite them. If your work changes a screen they cover, run their tests and report the result.

## Untouched
No file from the Election Commissions, no real row, no column mapping for a real file (written only when the real file is seen). Do not edit the tracker or any doc in the lead's list.
