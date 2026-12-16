# Wave 9 assignments: rules for every developer and QA agent

Read first: `docs/roadmap/WAVE9_ROADMAP.md` (section 2 holds the rules), `docs/decisions/WAVE9_DECISIONS.md` (L1 to L17), `docs/decisions/WAVE8_DECISIONS.md`. Your own file is `docs/roadmap/assignments/<you>.md`. The lead is the agent called `lead`; send the lead one message per question and carry on with something else while you wait.

## The short version of the rules

1. **Nothing leaves the machine.** No mail, requests, accounts, spending, contracts or downloads (no ffmpeg, ClamAV, image library, no `npm install` of a new package, no docker pull). Use only what is already on this laptop (MinIO, nginx and MySQL 8.4 images, node modules already installed).
2. **Done means done.** Only the child stories S-302 to S-309 can be closed by you, and only when every acceptance line is met with a passing test. A blocked parent stays blocked; you never edit its status.
3. **Nothing made up.** No invented evidence, approvals, signatures, counsel text, owners, dates, prices, source data. Placeholders stay placeholders. Release-gate boxes stay unticked (0 of 18).
4. **Invented data is labelled.** A rehearsal, dry run, drill or sample carries the word SIMULATED, SYNTHETIC or SAMPLE in its first heading and file name (L17). A test that needs a real service says "skipped" when the service is absent.
5. **New switches are off by default** (the live site ships from `dev`). Every new setting goes in your hand-back report with its description; the lead adds it to `.env.example` and the docs the checker reads.
6. **One branch, one set of files.** Work in your own worktree on `claude/wave9-devN`, branched from `claude/wave9-integration`. Edit only the files your assignment lists. A change you need in any other file goes to the lead (L16): the exact line, and the reason.
7. **Line endings.** A file keeps the line endings it has (most `.md`, `.ts`, `.json` here are CRLF; `deploy/**`, `*.sh`, `*.mjs` are LF). Check `git diff --stat` before every commit: a file that shows every line changed is wrong, fix it. New files copy the style of their folder.
8. **Tests carry ids.** Put `@E2E-nnn` from your block in the test title (Vitest and Playwright both). Use only ids in your own block. A browser test lives in `e2e/` and its title starts with the id. `npm run tracker -- --check` is the lead's job, but tag your tests exactly.
9. **Stop only programs you started.** Another project's containers run on this laptop; never stop, restart or touch them. Use your own port (3100 + your number, for example dev2 uses 3102) and throw-away database names that include your branch name.
10. **No pushing, no merging, no bare `git stash`.** Commit small, on your branch. Commit messages end with the line `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
11. **The machine is shared.** Until the lead says the other load test has finished, run nothing heavy: no full test suite, no Playwright, no docker, no build, no install. After that, run only the test files of your own area, one heavy run at a time; ask the lead to book a slot before a MySQL suite, a rehearsal or a Playwright run.
12. **Live status.** After each step run `node C:\Users\subba\AppData\Local\Temp\claude\s\413656233398\scratchpad\wave\status.cjs <you> working "what you are doing" S-123=working:note` (states: working, waiting, done, blocked). Update a story line when its state changes.

## Hand-back report (when a phase is finished)

Send the lead one message: branch and last commit id; per story what was built, which tests (ids) pass and the exact command that runs them; what is skipped and why; every shared-file line you need (script entries, route access entries, settings with descriptions, response shapes, `docs/E2E_SCENARIOS.md` rows, test ids used); anything you could not do honestly and what exactly is missing.

## Test id blocks

| Agent | Block |
|---|---|
| dev1 | E2E-502 to 521 |
| dev2 | E2E-522 to 551 |
| dev3 | E2E-552 to 571 |
| dev4 | E2E-572 to 591 |
| dev5 | E2E-592 to 621 |
| lead | E2E-622 to 641 |

Ids for the child stories S-302 to S-309 are already in `docs/stories/tracker.json`; use exactly those. Ids for parent-story work are given in your file; the lead adds them to the parent after they exist.
