# Public datasets: files or MySQL (S-255)

**Decision (December 2026): no public read moves to MySQL. The JSON and GeoJSON files stay authoritative and versioned in git, the history API keeps using the history store (SQLite by default, MySQL when `HISTORY_DB_URL` is set), and the other election routes keep answering from the files held in memory.** The measurements below show no latency, size, throughput or memory gain from MySQL on the history-heavy reads that would justify a second serving path. A CDN, if one is added, sits in front of files only: it is a way to deliver the files, not a third place for the data.

## What was measured

`scripts/measure-datasets.ts` builds the history store from the committed data (20,097 result rows) into a temporary SQLite file and a temporary MySQL database, then times four reads over HTTP on loopback, 5 warm-up requests and 100 timed requests each, one request at a time:

| Way of serving | Meaning |
|---|---|
| whole files | the client downloads the source JSON, parses it and filters it itself (what a file-only or CDN-only design would do) |
| memory | the server has parsed the files once and filters them in JavaScript per request (an approximation of how the app answers election reads today; the script's handlers are not the app's own) |
| history, SQLite | the `GET /api/v1/history/...` routes on a SQLite file |
| history, MySQL | the same routes on MySQL 8.4 in a local container, pool of 4 |

Run it again with:

```
MEASURE_MYSQL_URL=mysql://<user>:<password>@127.0.0.1:<port> npx tsx scripts/measure-datasets.ts 100
```

## Results

Laptop evidence only: Intel Core Ultra 9 275HX (24 threads), Windows 11, Node 26.13.1, two runs on one day. Latency is milliseconds, p50 / p95, shown as run 1 then run 2.

| Read | whole files | memory | history, SQLite | history, MySQL |
|---|---|---|---|---|
| one seat across elections | 61.9 / 77.8, 49.1 / 61.5 | 1.0 / 1.6, 0.7 / 0.9 | 4.3 / 6.0, 3.6 / 4.8 | 9.6 / 14.2, 7.5 / 11.3 |
| one party's seats over time | 135 / 301, 49.8 / 62.2 | 1.3 / 1.7, 0.7 / 1.0 | 7.1 / 9.2, 5.3 / 6.9 | 17.2 / 21.6, 15.6 / 18.4 |
| list of elections held | 51.1 / 64.7, 52.0 / 62.6 | 4.7 / 6.5, 4.1 / 5.3 | 3.6 / 4.8, 2.4 / 3.0 | 3.3 / 4.6, 3.0 / 5.4 |
| office holders on a date | 1.2 / 1.5, 0.8 / 1.1 | 0.3 / 0.4, 0.2 / 0.3 | 3.2 / 4.6, 2.6 / 3.4 | 3.7 / 6.5, 3.2 / 5.0 |

Payload sizes in bytes, plain / gzip (the same in both runs):

| Read | whole files | memory | history API (either engine) |
|---|---|---|---|
| one seat | 8,924,108 / 543,036 | 10,419 / 1,335 | 8,120 / 1,450 |
| one party | 8,924,108 / 543,036 | 443 / 167 | 1,789 / 515 |
| elections list | 8,924,108 / 543,036 | 257 / 91 | 2,229 / 305 |
| office holders | 41,254 / 5,683 | 17,689 / 2,720 | 14,966 / 2,031 |

The memory and history responses do not carry the same fields, so their sizes are only comparable in order of magnitude. The whole-file sizes are the two election files as stored; gzip sizes are computed by the script, which does not compress on the wire.

Building the store took about 0.7 s into SQLite and 6.0 to 6.3 s into MySQL.

## Reading of the numbers

- **MySQL is not faster than what is there.** It is slower than SQLite on the seat, party and office-holder reads and about the same on the elections list. It is slower than filtering in memory on three of the four.
- **The elections list** is the one read where both databases beat the memory filter, by 1 to 2 ms. The script's memory version scans all rows on every request and could compute the list once; that is not a reason to move it, and `GET /api/v1/history/elections` is already served by the store.
- **What matters for payload is answering the question on the server**: about 1.5 KB gzipped instead of 543 KB for one seat. The app already does this, from memory or from the history store.
- **MySQL is for deployment shape, not speed**: it lets several app instances share one history store with its append-only revision log. That is what `HISTORY_DB_URL` is for.

## Concurrency and memory (13 December 2026)

Each way of serving ran in a Node process of its own, with the load generator in another, for 5 seconds at each step, then the process was asked what it holds. MySQL was a local 8.4.13 container used by nothing else, API pool of 10.

```
MEASURE_MYSQL_URL=mysql://<user>:<password>@127.0.0.1:<port> MEASURE_MYSQL_CONTAINER=<container> npx tsx scripts/measure-datasets.ts 100
```

Requests a second (p95, ms) with 1, 16 and 64 callers at once. No request failed.

| Way of serving | Read | 1 | 16 | 64 |
|---|---|---|---|---|
| whole files (static, both election files, 8.9 MB a request) | any | 45 (34) | 68 (374) | 65 (1,395) |
| memory | one seat | 1,697 (0.8) | 3,498 (6) | 3,792 (19) |
| memory | one party | 1,468 (0.9) | 2,114 (9) | 2,037 (39) |
| history, SQLite | one seat | 421 (4) | 464 (44) | 454 (152) |
| history, SQLite | one party | 226 (7) | 246 (83) | 252 (274) |
| history, MySQL | one seat | 120 (14) | 977 (25) | 1,121 (68) |
| history, MySQL | one party | 195 (8) | 1,260 (16) | 1,486 (52) |

| Memory | Size |
|---|---|
| a bare Express process | 113 MiB resident |
| plus static files, after load | 126 MiB |
| with the election files parsed (memory), at start / after load | 119 / 132 MiB (heap 24 to 26 MiB against 20 bare) |
| history API on SQLite, after load | 134 MiB |
| history API on MySQL, after load | 177 MiB (driver and pool) |
| the MySQL server container, before / after the load | 474 / 515 MiB (128 MiB buffer pool; almost all of it is there with no data) |
| storage: source files / SQLite file / MySQL tables | 8.6 / 3.1 / 6.9 MiB |

- **Holding the files in the server costs about 6 MiB of heap.** Memory is not a reason to move them.
- **In-memory filtering has the highest throughput**, 2 to 3.4 times MySQL at 64 callers.
- **MySQL carries more concurrent load than SQLite** (2.5 to 6 times at 64 callers): the SQLite query runs on the application's event loop, one at a time. This matters if `/api/v1/history/*` ever becomes busy; then set `HISTORY_DB_URL`, or serve those answers from memory. It does not change where the files live.
- **Whole files are limited by their size**, about 600 MB a second over loopback here; on a real link this is what a CDN is for, and only for this: caching the files (and, with cache headers, finished responses) closer to readers. It cannot filter or query them.

## Consequences

| Data | Where it is served from |
|---|---|
| `data/generated/**`, `data/reference/**` | files in git, versioned, listed with checksums in the manifest; authoritative |
| GeoJSON boundaries | the same, unchanged; no geometry goes into a database |
| election, summary, swing and analytics routes | files loaded into memory, unchanged |
| `/api/v1/history/*` | the history store; MySQL is optional |
| loading history into MySQL | `HISTORY_DB_URL=mysql://... npm run history:build` (docs/HISTORY_STORE.md); idempotent |

No source, licence or provenance value changes, and no response shape changes.

## Not measured

- A CDN: none exists for this project, so edge caching, transfer over a real network and cache hit rates are unknown.
- Concurrency beyond one laptop: the load generator, the server and MySQL shared it, over loopback, for 5 seconds a step.
- Memory of the application's own election handlers: the script's in-memory handlers stand in for them.
- A managed or remote MySQL, where each query also pays network time; this would make the MySQL column worse for reads that issue several queries.

## When to look again

Measure again if the election data grows enough that startup parsing or resident memory becomes a problem, if a read needs a join the files cannot answer cheaply, or if a CDN is put in front of the app.

## Tools for the next decision (December 2026, second pass)

Nothing above changed. What was added so the next dataset is decided on the same footing:

- `docs/backend/DATASET_DECISION_TEMPLATE.md`: the per-dataset record (what it is, how it is read, options with measured latency and size, the questions numbers cannot answer, the decision, the switch, how to roll back). The default answer is no change.
- `npx tsx scripts/dataset-inventory.ts`: size, gzip size, rows and read pattern for every JSON file under `data/generated` and `data/reference`, with the datasets worth measuring marked (keyed or range reads of at least 500 KB). The read-pattern table is in `scripts/dataset-inventory-lib.ts`, tested in `tests/ops/datasetInventory.test.ts`. On 2026-12-11: 64 files, 46.8 MB; candidates beyond the history tables already measured: `census-units.json` (5.7 MB), `census-subdistricts.json`, the `lgd-*`, `village-*` lists beside the geometry. None of these has been measured against MySQL, and none moves.
- The history tables are already loaded into MySQL behind a switch that defaults to today's behaviour: `HISTORY_DB_URL` unset means the SQLite file (`server/history/store.ts`, tests in `tests/backend/history.repo.test.ts` and `tests/history/history.test.ts`). The loader is idempotent. The switch was not changed.
