# Decision record: serving one public dataset (S-255)

Copy this file to `docs/backend/dataset-decisions/<dataset>.md` for each dataset you decide on, fill every field and leave nothing as "n/a" without a reason. The default answer is **no change**: a dataset moves only when a measurement on the target hardware shows a gain that matters to a user or to the operator, and the move is behind a switch that defaults to today's behaviour. Regenerate the size table with `npx tsx scripts/dataset-inventory.ts`.

## 1. The dataset
| Field | Value |
|---|---|
| Dataset and path | |
| Source and licence (unchanged by this decision) | |
| Size on disk, gzip, rows | (from the inventory) |
| Who writes it and how often (build step, hand edit, importer) | |
| Versioned how (git, manifest checksum, revision log) | |
| Contains personal data? | no, or say what and stop: this template is for public data only |

## 2. How it is read today
| Field | Value |
|---|---|
| Routes or components that read it | |
| Read pattern (whole file, keyed lookup, range or aggregate, spatial) | |
| Typical request: which key, how many rows come back, payload size gzipped | |
| Request rate and peak (from access logs when they exist; otherwise "not known") | |
| Served by today (memory, file, history store, CDN) | |

## 3. Options compared
Latency is milliseconds p50 / p95 on the named machine, one request at a time unless a concurrency run is stated. State the machine, the Node and MySQL versions and the date. A laptop run is evidence of relative cost only.

| Option | Payload gzip | p50 / p95 | Concurrency result | Cold start or build time | Operating cost and moving parts |
|---|---|---|---|---|---|
| A. Files in git, served behind a CDN with long cache and a content hash in the URL | | CDN: not measurable until one exists (S-257) | | none | one more service |
| B. Files held in memory by the app, filtered per request | | | | parse time at start, resident memory | none |
| C. MySQL (`HISTORY_DB_URL`-style switch) | | | | load time, idempotent? | a database every instance shares |
| D. Today's behaviour (record it even when it is one of A to C) | | | | | |

Measurement command and its output file: `MEASURE_MYSQL_URL=... npx tsx scripts/measure-datasets.ts 100` (history reads) or the dataset's own script. Paste the JSON next to this record, or link to it.

## 4. Questions the numbers cannot answer
- Does an edit need a review trail the database gives (revision log) or git already gives?
- Do several app instances need to see one consistent copy at the same moment?
- Is there a join or filter the file form cannot do cheaply?
- What happens when the database is down: does this read fail, or fall back?
- Rollback: what is the one command that returns to the previous way, and what data is lost by doing it?

## 5. Decision
| Field | Value |
|---|---|
| Decision | stay as is / move to ... / load into MySQL behind a switch, default off |
| Switch (name, default, where documented in `.env.example`) | |
| What is NOT changing (sources, licences, response shapes) | |
| Evidence that justifies it (table rows above) | |
| Re-measure when | (size grows by x, a CDN exists, a join is needed) |
| Decided by and date | the owner; a developer's recommendation is not a decision |

## 6. Verification after any change
- [ ] The switch unset gives byte-identical responses to before (a test says so).
- [ ] The switch set gives the same response shapes (contract test).
- [ ] The loader is idempotent and its row counts match the source file (a test says so).
- [ ] The decision is recorded in `PUBLIC_DATASETS_DECISION.md`'s table of consequences.
