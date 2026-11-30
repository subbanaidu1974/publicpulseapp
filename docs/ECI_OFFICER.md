# Election commission officer board

A console for an election commission officer (role `eci_liaison`; admins may also open it). It lives at `#/eci-officer` (admins get a link on the civic admin home) and talks to `/api/v1/civic/eci` (`server/civic/eci/index.ts`, repository `server/data/repos/eciBoard.ts`, screen `src/components/civic/consoles/EciConsole.tsx`).

## What it does

| Part | Behaviour |
|---|---|
| Four work streams | Central election requirements, State election requirements, Budget, Scheduling and dates. Each has an owner (a person or a Claude session, free text), a status (not started, in progress, blocked, done), a progress figure 0 to 100 and a log. The officer updates them; the log keeps who (as a pseudonym) wrote what and when. |
| Requirements | Central, or for one state (AP or TG). Open, in progress, done, dropped. Counts show on the stream cards. |
| Budget | Lines with a planned amount and a spent amount in whole rupees. Spent cannot pass planned (raise the plan first). Totals shown. |
| Schedule | Poll dates per state. A date is **proposed** until it has an https source link and the officer marks it **announced**. Impossible dates are refused. |
| History | The last four loaded elections per state (AP and TG: Lok Sabha and Assembly) from `data/generated/elections.json`: seats, average turnout, seats by party. Constituency level only. |
| Ward level | Shown as **not loaded**. |

## What it does not do

* **The streams are tracked work, not running software.** Nothing starts an agent. A stream's owner can be a person or a Claude session that someone else started; the officer sees what they report.
* **Nothing is filled in.** The board starts with four empty streams. No requirement, amount or date is seeded; the first release contains no real election schedule.
* **No download from any election website happened.** Municipal ward results are published by the State Election Commissions (Andhra Pradesh and Telangana), not by the Election Commission of India. Each file would need its name, address and size approved by the officer before it is fetched, and a terms check (the existing sourcing log in `docs/data/ELECTORS_AND_STATIONS.md` records that the AP CEO site disallows crawling and the Telangana sites were unreachable). Ward-level import, and polling-station (Form 20) results, are not built.
* **No voter-level data**, ever: only counts.
* The past-elections list shows what the repository already holds (AP: 2014, 2019, 2024 Assembly and 2019, 2024 Lok Sabha; TG: 2014, 2018, 2023 Assembly and 2019, 2024 Lok Sabha). The last four per state are shown. Years before 2014 are not loaded.
* The Telugu text of the console is machine-drafted and has not been read by a Telugu speaker.
* The console is in the main app bundle's own route, not the lite civic bundle, which is at its size budget.

## Open decisions for the officer

1. Approve (or refuse) fetching each State Election Commission ward-results file, once the exact file names and addresses are listed.
2. Whether polling-station level (Form 20) results are wanted, and from which source.
3. Who the four stream owners are.
