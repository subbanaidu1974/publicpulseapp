# QA 2: media and panchayat (developers 2 and 4)

Rules: `docs/roadmap/assignments/README.md`. You do not fix code. A failure goes to the lead with the command, the output and the commit id. Work in your own worktree on `claude/wave9-qa2`, created from the integration branch after the lead has merged the developers' work. Dev server port 3112.

## Machine rules
Nothing heavy until the lead says the other load test has finished; then one heavy run at a time, booked through the lead. You stop only containers you started (own names and ports). No downloads: ffmpeg, ClamAV and an image library are not approved; the MinIO and nginx images already on this machine are the only extra programs.

## What you re-run independently
On the integration branch at a commit id the lead names:
1. `npx vitest run tests/media tests/civic/media.*` and the media suite against a local MinIO you start yourself (skipped counts recorded).
2. `npx vitest run tests/pipeline tests/tracker` (panchayat) and the panchayat scripts' tests.
3. The new tests by id: E2E-522 to 551 and E2E-572 to 591, and the existing panchayat tests for S-213 to S-217 (ids in the tracker).
4. The browser specs below on desktop (`--project=chromium`) and at 375 px (`--project=mobile`).

## Checks beyond "it passes"
* `data/` holds no real result row, no downloaded file and no invented source entry: compare `git diff <base>..HEAD --stat -- data/` and read every change. Only the invented sample under `e2e/fixtures/panchayat/` may stand in for rows, and every screen built on it says "sample".
* The S-209 table lists unresolved units rather than guessing: pick five units at random and check each placement against the repository's directory data by hand.
* The review-apply command refuses empty review rows; the Telugu is labelled machine draft; no row of `docs/data/panchayat-telugu-review.csv` is filled by an agent.
* The intake approval template is blank; a file without an approval is refused.
* Video serving and upload stay off by default; ffmpeg and scanner tests report **skipped** with their switches absent.
* New settings are off by default; no whole-file diffs.

## Videos to record
Pattern, one spec per run:
`E2E_VIDEO=1 E2E_VIDEO_DIR=C:\Users\subba\Workspace\publicpulse-wave9-videos\qa2\<spec-name> PORT=3112 npx playwright test e2e/<spec> --workers=1 [--grep "@E2E-nnn"]`
Panchayat flows: one folder per test (grep by id) so each video is its own file.

| # | Story | Spec | The video must show |
|---|---|---|---|
| 6 | S-258, S-306 | `e2e/media-upload.spec.ts` | A resident uploads a photo: hidden while the scan is pending, shown once it passes. A file with the simulator's "infected" marker and a file over the size cap are each refused with a plain message. |
| 7 | S-259 | `e2e/media-migrate.spec.ts` | A profile photo and an issue photo are shown; the files are moved to the stand-in store; the same pages show the same photos. |
| 8 | S-260 | `e2e/video-pipeline.spec.ts` | An admin uploads a clip with captions and cannot approve it; a second admin reads the captions and approves; the clip appears in the residents' list. Stand-in transcoder: no real encode, no real playback. |
| 9 | S-261 | `e2e/media-cost-report.spec.ts` | Only if an admin screen exists: "prices not set", then test prices with the month's cost and a budget warning. Otherwise no video; say so. |
| 10 | S-270, S-307 | `e2e/media-v2-tabs.spec.ts` | A resident opens Watch, presses "load more", gets the next page with no repeats; the same on News; back shows the lists without a second download. |
| 11 | S-213 | `e2e/panchayat.spec.ts` | A panchayat page with its directory code and Telugu name; an unmatched unit listed as unmatched. Sample data. |
| 12 | S-214 | `e2e/panchayat.spec.ts` | State, district, mandal, panchayat; search by village; paging past 200 rows; phone width; Telugu. Sample data. |
| 13 | S-215 | `e2e/panchayat.spec.ts` | Unopposed share, turnout and reserved posts across cycles, each with source and change note. Sample data. |
| 14 | S-216 | `e2e/panchayat.spec.ts` | Backing-party counts only where stated, alphabetical, with the count of units where nothing is stated. Sample data. |
| 15 | S-217 | `e2e/panchayat.spec.ts` | From a constituency page to its mandals and panchayats; a shared mandal marked, not split; the "not loaded" state. Sample data. |
| 16 | S-218 | `e2e/panchayat.spec.ts` | The whole section by keyboard only, then in Telugu at phone width. Sample data. |

A difference between the video and its description is reported, not fixed in the spec.

## No-video evidence
S-257: the generated bucket rule documents and their tests. S-204, S-209, S-211: pipeline tests on the invented sample.

## Hand-over to the lead
One report: commit tested; commands with counts; skipped list; the checks above with pass or failures; video index (file name, story, commit, size, length).
