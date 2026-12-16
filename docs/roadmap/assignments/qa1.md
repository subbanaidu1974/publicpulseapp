# QA 1: data layer and providers (developers 1 and 3)

Rules: `docs/roadmap/assignments/README.md`. You do not fix code. A failure goes to the lead with the command, the output and the commit id; the lead sends it to the developer. Work in your own worktree on a branch `claude/wave9-qa1` created from the integration branch after the lead has merged the developers' work. Dev server port 3111.

## Machine rules
Run nothing heavy until the lead says the other load test has finished, then one heavy run at a time, booked through the lead: the MySQL suites and the Playwright runs are heavy. You stop only containers and servers you started, by their own name.

## What you re-run independently (not the developers' word)
On the integration branch, at a commit id the lead names:
1. `npm run test:backend` and the provider tests (`npx vitest run tests/civic/providers tests/backend`), on SQLite.
2. `npm run test:mysql` and `npm run test:mysql:app` on a throw-away MySQL 8.4 container you start yourself (own container name and port, removed by you at the end).
3. The new tests of S-302 to S-305 and the parent work by id: E2E-502 to 521 and E2E-552 to 571 (`npx vitest run -t "E2E-5"` with the id, or the file the developer names).
4. The browser specs below.
Record for every command: the commit, the exact command, passed, failed and skipped counts, run time.

## Checks beyond "it passes"
* Every real-service test (real key service, real MySQL replica, MinIO off-server copy, real mail vendor, real SMS gateway) shows **skipped** when its switch is absent. Run once with the switches absent and confirm none says passed.
* Every drill, rehearsal and dry-run record made in this wave is headed SIMULATED or SYNTHETIC in its first heading and its file name (L17). List any that is not.
* No file under `data/` and no credential, token or real phone number or address appears in the developers' diffs (`git diff <base>..HEAD` and a grep for key-looking strings).
* New settings are off by default: with no setting changed, the server starts and behaves as before (run the existing smoke spec).
* Line endings: `git diff --stat` shows no whole-file diffs.

## Videos to record
Command pattern, one spec per run so each has its own folder (L11):
`E2E_VIDEO=1 E2E_VIDEO_DIR=C:\Users\subba\Workspace\publicpulse-wave9-videos\qa1\<spec-name> PORT=3111 npx playwright test e2e/<spec> --project=chromium --workers=1`
Then copy nothing into the repository. For the MySQL specs use `E2E_MYSQL_URL` as `docs/backend/MYSQL_SUITES.md` describes.

| # | Story | Spec | The video must show |
|---|---|---|---|
| 1 | S-256, S-302 | `e2e/db-deadline.spec.ts` | Every database connection is held. A resident opening the issues list sees "service busy, try again" within about 10 seconds, not a hung page. The connections are freed and the list loads. |
| 2 | S-256 | `e2e/window.spec.ts` | During the read-only window a resident can read, a new report is refused with a plain notice. After the window the report goes through. |
| 3 | S-268 | `e2e/civic-moderation.spec.ts` | A moderator takes an issue down; the public list no longer shows it; reopening the unchanged list is answered from the browser cache (304, shown in the test output). |
| 4 | S-179, S-304 | `e2e/notify-email.spec.ts` | A resident signs up by email, reads the code in the simulator mailbox and gets in. With the daily cap spent the next sign-up shows "try again later". |
| 5 | S-172 | `e2e/civic-signup.spec.ts` | A resident signs up by phone; the code arrives in the strict simulator inbox as a registered text; the resident gets in. Simulator only. |

If a flow does not match the description, the video is still kept and the difference is reported. Do not edit a spec to make it match.

## No-video evidence
S-271: the three load-run reports the lead records (you only read and file them). S-273: the timed restore rehearsal log and the backup-age check output. S-174: the drill records. S-173: the trial runner output against the simulator.

## Hand-over to the lead
One report: commit id tested; each command with counts; skipped list; the honesty checks above with pass or the list of failures; video index (file name, story, commit, size, length); anything you could not run and why.
