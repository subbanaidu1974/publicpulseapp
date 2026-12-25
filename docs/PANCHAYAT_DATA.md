# Panchayat elections: data format, sources and roadmap (S-203 to S-218)

Status on 2026-11-25: the section shows **party totals only**, read from English Wikipedia (CC BY-SA 4.0, S-219) and, for the newest rounds, from news reports checked against each other (S-220). No State Election Commission data and no unit-level (village or constituency) result is loaded. Nothing on the page is estimated.

### What is loaded (S-219, S-220)

| State | Level | Cycle | What we hold | Source page (revision) |
|---|---|---|---|---|
| TG | Gram panchayat | **Dec 2025** | INC, BRS, BJP and others as **ranges** (no final count found; reports disagree), 12,727 gram panchayats | News reports, 4 outlets (S-220) |
| TG | Gram panchayat | 2019 | Top 3 parties' seats, posts | 2019 Telangana local elections (1387651623) |
| TG | ZPTC, MPTC | 2019 | Top 3 parties' seats, posts | same |
| TG | ZPTC, MPTC | 2014 | Party seats for the Telangana districts of undivided AP | 2014 Andhra Pradesh rural local bodies elections (1344762082) |
| AP | ZPTC, MPTC | **5 Nov 2026** | Party seats where two outlets with final counts agree; unopposed seats; disputed figures left out | News reports, 2 outlets agreeing plus a partial count not used (S-220) |
| AP | Gram panchayat | 2021 | Sarpanch seats by party and phase, phase dates, turnout for phases 1 and 2 | 2021 Andhra Pradesh local elections (1383614314) |
| AP | ZPTC, MPTC | 2014 | Party seats for the AP districts of undivided AP | 2014 page above |

Not loaded: a final Telangana 2025 count, Telangana MPTC and ZPTC after 2019 (none found; status unconfirmed), AP ZPTC and MPTC 2021, any AP gram panchayat after 2021 (none found), any 2013 gram panchayat, and everything at unit level. Known problems inside the source are recorded as caveats on each election and shown on the page.

None of these figures has been checked against the Commissions. Wikipedia figures cite news reports we have not read. News-report figures are numbers only with links; the licence record `news-reports-facts` is marked as needing a counsel decision, and share-alike on a compiled table (Wikipedia) has not been decided either.

## What the section will hold

| Level | Meaning | Party symbols? |
|---|---|---|
| `gp` | Gram panchayat: sarpanch and ward members, village by village | No. Officially non-party |
| `mptc` | Mandal parishad territorial constituencies | Yes |
| `zptc` | Zilla parishad territorial constituencies | Yes |

Target is unit level: one row per panchayat or territorial constituency. Until a commission source is cleared we hold party totals per election instead. We do not request, hold or accept electoral-roll or voter-level data. A file with any field that looks voter-level or personal (voter, EPIC, elector, roll, Aadhaar, phone, mobile, address) is refused by `validatePanchayatFile` in `src/lib/panchayat.ts`.

## File format

One file per state at `data/reference/panchayat/results-<ST>.json`. An election carries either `units` (commission source) or `tallies` (secondary source, which must also carry `evidence` and `caveats`). Unit-level shape:

```json
{
  "state": "TG",
  "source": { "publisher": "", "url": "", "licence": "", "terms": "", "retrieved": "YYYY-MM-DD", "quality": "commission" },
  "elections": [
    { "id": "tg-gp-2025", "level": "gp", "year": 2025, "period": "YYYY-MM", "phases": [{ "date": "YYYY-MM-DD", "turnoutPct": 0 }],
      "units": [ { "lgdCode": "", "name": "", "district": "", "mandal": "", "posts": 8, "contested": 20, "unopposed": false, "turnoutPct": 81.2,
                   "winner": { "name": "", "partyBacked": "" } } ] }
  ]
}
```

`partyBacked` is filled only where the source states it. It is never inferred, and media or party claims are not used.

## Importing an approved file (S-212)

Unit rows enter only through `scripts/panchayat-import.ts` (code in `pipeline/panchayat/`):

```powershell
npx tsx scripts/panchayat-import.ts --mapping <mapping.json> --input <file>        # a file the owner supplied
npx tsx scripts/panchayat-import.ts --mapping <mapping.json> --url <approved url>  # a fetch
# add --dry-run to check without writing
```

The Commissions' file layouts are unknown, so none is built in. Each layout is described by a mapping file written when the file is in hand. No mapping for a real source exists yet.

### Approvals

`data/reference/panchayat/approved-sources.json` is committed **empty**. Nothing can be imported until the owner approves a source and an entry is added:

| Field | Meaning |
|---|---|
| `id`, `state` | Name of the approval; `AP` or `TG` |
| `url` and/or `sha256` | The exact URL approved for fetching, and/or the SHA-256 of the approved file's bytes. A supplied file is matched by its hash only |
| `publisher`, `licence`, `terms`, `quality` | As the source states them; `quality` is `commission` or `secondary` |
| `licenceKey` | A key already registered, with its evidence, in `data/reference/licences.json` |
| `approvedBy`, `approvedOn` | Who approved it and when (`YYYY-MM-DD`) |
| `retrieved` | Required for a supplied file: the day it was obtained. A fetch records the day it ran |
| `fixture` | Tests only. The output is marked as a sample and cannot be written under `data/` |

`--approvals <other list>` is accepted only for a dry run or an `--out` folder outside `data/`.

### Mapping file

```json
{
  "schema": 1, "format": "csv", "state": "TG",
  "election": { "id": "tg-gp-2025", "level": "gp", "year": 2025, "period": "2025-12", "caveats": [] },
  "columns": { "name": "<column>", "district": "<column>", "mandal": "<column>", "posts": "<column>", "reservationCategory": "<column>" },
  "values": { "reservationCategory": { "<as the source writes it>": "SC" } }
}
```

- `format` is `csv`, `xlsx` (needs `sheet`; `headerRow` is the non-empty row holding the headers, default 1) or `json` (`rowsPath` is the dot path to the list of rows).
- Fields that can be mapped: `name`, `district`, `mandal`, `lgdCode`, `posts`, `contested`, `unopposed`, `turnoutPct`, `winnerName`, `partyBacked`, `party` (MPTC and ZPTC only), `reservationCategory` (`SC`, `ST`, `BC`, `GEN`), `reservationWomen`. `district`, `mandal` and `posts` may instead be one value for the whole file under `constants`.
- `unopposed`, `reservationCategory` and `reservationWomen` need a `values` table. A value the table does not list stops the import. An empty cell means "not stated" and stays empty.
- A file with any column or key that looks voter-level or personal is refused whole. This includes a column of elector totals (the pattern matches "elector"); remove such a column before approving the file.

### What a run does

For gram panchayat rows the command also prints how many units match the Local Government Directory, in a dry run too: a low rate usually means a wrong column mapping. It checks the approval (before anything is sent, for a URL), reads the file, applies the mapping, validates the result with `validatePanchayatFile`, and writes `data/reference/panchayat/units-<ST>.json`, adding the election and keeping each election's own source. For a real (not sample) file written there it also rewrites the dataset manifest and `docs/ATTRIBUTION.md`.

A fetch makes two requests (`robots.txt`, then the file) with a generic User-Agent and a pause between them, follows no redirect, stops at 20 MB, and fetches nothing when `robots.txt` refuses the path or cannot be read. The terms of the site are not read by the tool: that is part of the owner's approval. The pipeline has only been run on invented test files and a local stub server.

## Elections targeted ("last few")

Cycles below come from news reports found on 2026-11-25. **They are unverified** until the commission source is read (S-204). Dates and counts are to be taken from the source, not from this table.

| Story | State | Level | Cycle | Status |
|---|---|---|---|---|
| S-205 | TG | Gram panchayat | December 2025 (3 phases) | Blocked on S-204; no secondary source found |
| S-206 | TG | Gram panchayat | January 2019 | Blocked on S-204 |
| S-207 | TG | MPTC, ZPTC | 2019; next round if held | Blocked on S-204 |
| S-208 | AP | Gram panchayat | February 2021 (4 phases) | Blocked on S-204 |
| S-209 | AP | Gram panchayat | 2013 (undivided AP) | Blocked on S-204 |
| S-210 | AP | MPTC, ZPTC | 2021 | Blocked on S-204 |
| S-211 | AP, TG | MPTC, ZPTC | 2014 (undivided AP) | Blocked on S-204 |

Whether AP has held a newer round, and whether Telangana has held its parishad round, is unchecked.

## Roadmap

1. **Foundation (done, S-203, S-219).** Section, data format, checks, API, tests, and party totals from a secondary source.
2. **Source clearance (S-204, needs the owner; send-ready letters and reply log in docs/decisions/panchayat-request-package/, unsent; background in docs/PANCHAYAT_PERMISSION_REQUESTS.md).** The commission sites could not be opened by our tools. The owner reads each site's terms and either supplies result files or approves a written request for reuse. We send nothing ourselves. Any open-licence alternative (data.gov.in, a state open-data portal) is checked here.
3. **Pipeline (S-212, built).** See "Importing an approved file". Tested on invented files, never live sites.
4. **Load the cycles (S-205 to S-211).** Newest first: TG gram panchayat 2025, AP gram panchayat 2021, then parishad rounds, then earlier cycles.
5. **Join to places (S-213).** Match units to LGD codes and Telugu names; report unmatched units, never guess.
6. **Browse (S-214).** State, district, mandal, panchayat, with search by village name.
7. **Compare (S-215, S-216).** Unopposed share, turnout and reserved posts across cycles; sourced backing-party tallies, labelled as backed and not as wins.
8. **Connect (S-217).** Panchayats listed from constituency pages.
9. **Close out (S-218).** Native Telugu review, accessibility, full e2e.

Steps 3 to 9 cannot start before step 2 except the join and browse screens, which can be built on fixture data.

## Rules for this section

- A result is shown only from a source whose terms allow reuse, with its credit.
- Placeholders and fixtures never count as real data and never ship in `data/reference`.
- No scraping of a site whose terms forbid it; request volume stays low; nothing is fetched without the owner's go-ahead.
- Telugu text stays marked machine-drafted until a native speaker reviews it.

## Screens built on sample data (S-221)

The Browse by place section and the cycle table exist and work, but only on an invented sample. Today `data/reference/panchayat` holds no `units-<ST>.json`, so the page says village-level results are not loaded.

- **Real unit rows go in** `data/reference/panchayat/units-<ST>.json` (same file shape as the totals files, elections carry `units`). They are matched to the Local Government Directory by `lgdCode`, or by district, mandal and name when that is unique. Rows that cannot be matched, or whose code belongs to another district or mandal, are listed and never guessed.
- **The sample** is `e2e/fixtures/panchayat/units-TG.json`: real place names from the directory, invented numbers, winners named `SAMPLE WINNER n`, marked `"fixture": true`. The server loads it only when started with `PANCHAYAT_UNITS_DIR` (the browser tests set this). A test fails if any file in `data/reference/panchayat` is marked as a sample.
- **To look at the sample screens yourself**, start the dev server with the variable set:

```powershell
$env:PANCHAYAT_UNITS_DIR = (Resolve-Path e2e/fixtures/panchayat).Path; npm run dev
```

- **Not built:** MPTC and ZPTC place matching (only gram panchayats are matched), electors-weighted turnout, a map.

## Matching, comparing and linking (S-213 to S-218)

- **Matching.** A unit matches by LGD code (district and mandal must agree), or by district, mandal and name when that is unique. Inside one known mandal a name also matches when it differs only in how a sound is written (ee/i, oo/u, aa/a, w/v, an h after t d b k g p j or s, doubled letters), provided one panchayat and one row fit and no exact row holds that panchayat. A leading list number such as "10)" is ignored. A gram panchayat the directory gives no mandal matches only by code, and only when the name agrees too. Two rows claiming one panchayat are both conflicts.
- **Match report.** `npx tsx scripts/panchayat-match.ts [--units <units-ST.json>] [--json <report.json>]` prints the rate, every unmatched unit and every conflict. Without `--units` it reads the sample, whose rate says nothing about real files. On the real Telangana rows (2026-12-25, directory of 2026-12-08): 2019 8,293 of 12,018 (69%), 727 of them by a spelling variant; 2025 9,791 of 12,735 (77%), 728 by a variant. Andhra Pradesh has no unit rows.
- **Reservation.** A unit may carry `reservation: { "category": "SC" | "ST" | "BC" | "GEN", "women": true | false }`, each only as the source states it. `GEN` means the source states the post is unreserved; a missing value is shown as "not stated". The cycle comparison shows each cycle's source, caveats and what differs from the cycle before.
- **Party counts.** Gram panchayats count only units where `winner.partyBacked` is stated, labelled as backing. MPTC and ZPTC count `winner.party` as published. Parties are listed by name; the units with nothing stated are counted and shown.
- **Browsing.** Lists are paged at 200 rows. The view (election, district, mandal, search, page) is kept in the address after `#/analytics/panchayat?` and can be shared.
- **Constituency pages** list the seat's mandals (from `ac-units.json`) and the gram panchayats the directory puts under them. A mandal shared between seats is marked and listed whole under each. A panchayat shows a result only when a row of the newest loaded gram panchayat election was matched to it; otherwise "not loaded". API: `GET /api/v1/analytics/panchayat/:state/constituency/:acNo`.
- **Telugu** strings of these screens are machine-drafted and need review by a native speaker. Server notes under the tables are in English only.

## Native review

The Telugu text on the panchayat screens was machine-drafted and reviewed on 2026-12-23 (story S-218; the reviewed sheet is `docs/data/panchayat-telugu-reviewed-2026-12-23.csv`). Wording added or changed later is unreviewed. To review it:

1. `npx tsx scripts/panchayat-telugu-review.ts` lists every English and Telugu string pair used by the panchayat screens and writes `docs/data/panchayat-telugu-review.csv` (opens in Excel with Telugu intact) and `docs/data/panchayat-telugu-review.md` (the same table for reading). Run it again after any wording change; a test fails if the committed CSV is out of date.
2. The reviewer opens the CSV and reads the columns key, where it appears, English and Telugu (machine-drafted). In every row they type the final Telugu in "Reviewer's Telugu": where the draft is right they copy it in, where it is wrong or unnatural they correct it, and they may add a reason in "Notes". Keep any `{n}` or similar placeholder exactly as written.
3. The reviewer sends the corrected CSV back. `npm run panchayat:apply -- docs/data/panchayat-telugu-review.csv` copies each "Reviewer's Telugu" into the matching key of `src/components/analytics/analyticsText.ts`. It refuses a file with an empty "Reviewer's Telugu" row unless told `--partial` (then only the filled rows are applied and the rest stay drafts); `--check` validates without writing. A string is never changed without a reviewer's text. Then rerun the script of step 1 and the tests and record the review on S-218.
4. Any string with no Telugu is listed with an empty Telugu cell and a note. At the time of writing every panchayat string has a draft. Notes that the server sends with the data (the caveats inside each results file) are English only and are not part of this sheet.

## Intake of a cleared file (S-204)

When the owner has saved a result file with written reuse permission, it goes in `data/panchayat-intake/` (the folder's contents are not committed; see its README) with a filled copy of `approval.template.json` naming the file's hash and the source. `npm run panchayat:intake -- --hash <file>` prints the hash; `npm run panchayat:intake -- --file <name> --mapping <mapping.json> [--dry-run]` imports it. A file with no approval, or a file that no longer matches the hash in its approval, is refused. The template ships blank: no source is named and no permission is recorded by anyone but the owner. `npm run panchayat:undivided -- --units <file.json>` places the units of a 2013 or 2014 (undivided-state) file in today's two states from directory data already in the repository; units it cannot place are listed, not guessed. `npm run panchayat:checksheet` writes the blank screen-reader check sheet for a person to fill in.
