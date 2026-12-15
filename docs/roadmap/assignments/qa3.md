# QA 3: compliance, gate, pilot, runbooks, and the honesty audit

Rules: `docs/roadmap/assignments/README.md`. You do not fix code. A failure or an honesty finding goes to the lead with the file, the line and the commit id. Work in your own worktree on `claude/wave9-qa3`, created from the integration branch. Dev server port 3113. You keep the video index for all three QA agents.

## Machine rules
Nothing heavy until the lead says the other load test has finished. The full `npm run ci` is the heaviest run: it is booked through the lead and run alone, after each merge round.

## What you re-run independently
Developer 5 and lead work, at a commit id the lead names: the new tests by id (E2E-592 to 621 and E2E-622 to 641), `npx vitest run tests/compliance tests/gate tests/pilot tests/docs`, `npm run gate:status` (output saved), the three browser specs below, and after each merge round the full `npm run ci`, `npm run check:docs`, `npm run tracker -- --check`, and a line-ending check on every merged file (`git diff --stat <base>..HEAD` has no whole-file diffs; files under `deploy/` and `*.sh` and `*.mjs` are LF, the rest keep their own).

## The honesty audit (after each phase, written into your report)
Check each line and say pass or list the failure with file and line:
1. No story is `done` in `docs/stories/tracker.json` unless every id in its `tests[]` exists and its acceptance is met. Only S-302 to S-309 (and S-271 if the lead's load runs met every limit) may have been moved to done in this wave. Every parent story is still blocked or in progress, with a note that names exactly what is missing.
2. Release gate: `npm run gate:status` still says 0 of 18. No tick box, owner, date or approver was added or changed under `docs/gate/**`.
3. No owner, signature, approval, counsel name or text, grievance officer, on-call person, price, source entry or number was invented. Search the merged diff for names, mailboxes (anything other than `example.org`, `example.invalid` placeholders) and phone-number-like strings.
4. Artefacts still say DRAFT in code and files (`docs/compliance/artefacts.json`, notice files). The counsel package still says it was not sent.
5. Every rehearsal, drill, dry run, sample and simulator record is headed SIMULATED, SYNTHETIC or SAMPLE (L17). The pilot dry-run report is not referenced as gate row 3 evidence; the internal self-assessment is headed INTERNAL, NOT INDEPENDENT and not filed as row 2.
6. Nothing left the machine: no new dependency in `package.json` or the lockfile, no downloaded file in the repository, no new account or key, no script that calls an outside address by default.
7. New settings are off by default: with defaults, the server starts and the existing smoke specs pass.
8. `docs/decisions/WAVE9_DECISIONS.md` has an entry for every decision a developer made that the lead did not (ask the lead if one is missing), each marked lead-decided.
9. Tracker notes written by the lead (phase 4): each names what exists and the one thing missing, with no word that claims more than the tests show.

## Videos to record
`E2E_VIDEO=1 E2E_VIDEO_DIR=C:\Users\subba\Workspace\publicpulse-wave9-videos\qa3\<spec-name> PORT=3113 npx playwright test e2e/<spec> --workers=1`

| # | Story | Spec | The video must show |
|---|---|---|---|
| 17 | S-171, S-305 | `e2e/privacy.spec.ts` | The privacy page and a sign-up notice in English and Telugu: "not yet appointed" with no contact set; the same test name and mailbox in both places once a test contact is set. |
| 18 | S-182, S-308 | `e2e/pilot-limits.spec.ts` | With the pilot switch on: an invited resident in a pilot mandal signs up; a resident elsewhere, and one with no invitation, each see a plain refusal. |
| 19 | S-276, S-309 | `e2e/api-docs.spec.ts` | A visitor opens the API reference from the app, searches for a route and reads its description. |

## Video index (you keep it for everyone)
A table in your report: file name, story, spec, commit, size, length, recorded by. No video may show real personal data; open each and say so. Videos stay outside the repository.

## Hand-over to the lead
One report: commit tested; commands with counts; the nine honesty checks; the video index; anything you could not run.
