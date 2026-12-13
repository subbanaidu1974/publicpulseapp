# Cutover of the four civic stores to MySQL (S-256)

This is the runbook for `npm run cutover` (scripts/cutover.ts, server/data/cutover.ts, server/data/readOnlyWindow.ts).
It moves the four stores (identity, issues, survey, audit) from their SQLite files to four MySQL databases and proves the copy.

## What is done and what is not

Done and tested (tests/backend/cutover.test.ts, tags E2E-349 and E2E-350, against MySQL 8.4 in a container):

- a dry run that reads only and lists every reason a run would be refused;
- a copy in foreign-key order that takes the target's BEFORE INSERT triggers off for the load and puts them back, in every case, and compares the trigger list before and after;
- verification by row count and an order-independent digest per table;
- the audit head is set to the end of the copied chain, after the chain has been verified with the application's key (`adoptHead`);
- the read-only window, and rollback.

Not done, and not claimed:

- The running application is NOT switched to MySQL. Most modules still read the legacy SQLite stores; `PP_DB_<STORE>_URL` is read only by this tool and by the repositories that already exist. After `run` the MySQL databases are a verified copy, not the live data.
- No real data has been copied. Every number below comes from SYNTHETIC rows on one laptop and says nothing about production volumes or time.
- The two rehearsals on a copy of real data, signed by the data owner, are still to be done.
- The copy and the digests page on the primary key (keyset paging, server/data/copy.ts; tests/backend/copyKeyset.test.ts, E2E-430 and E2E-431), so their time grows with the rows. A table without a primary key, or with a NULL in one, is still paged with OFFSET and takes quadratic time. No large copy has been timed: measure on a real copy before booking a window.

## Order of work

1. `npm run cutover -- prepare` creates the tables in the four MySQL databases (the migrations) and adds `ivr_call.dialect` to the issues SQLite file if it is not there yet (the application adds it the first time the IVR code runs). Safe to repeat. This is the only write the tool makes to a source file; `plan`, `run` and `verify` open the sources read-only.
2. `npm run cutover -- plan` is the dry run. Exit code 1 means refused; the lines say why: a target without tables, a target table that already has rows (it is never overwritten), a source table with rows and no table in the target, different columns.
3. `npm run cutover -- window on`. Writes answer 503 from now on, reads carry on. `run` refuses without it.
4. `npm run cutover -- run --yes --report cutover.json` plans all four stores first and copies only if all four are clean. Order: identity, issues, survey, audit.
5. `npm run cutover -- verify` compares again (counts and digests); run it also later, by someone else.
6. Switching the application is a separate step that does not exist yet (see above). The window stays on until you switch it off.

Before the application is switched, rollback is `npm run cutover -- rollback`: it switches the window off. The copy only reads the SQLite files, so there is nothing to restore (the column `prepare` may have added is one the application adds itself). Before another attempt empty the targets with `wipe --confirm <the four database names, comma separated>`; the names must match the databases the URLs point to.

The database user in `PP_DB_<STORE>_URL` needs CREATE and DROP TRIGGER on its database for `run`. The store files come from `CIVIC_DB` / `CIVIC_<STORE>_DB`, the MySQL side from `PP_DB_<STORE>_URL` (`.env.example`).

After the application has been switched (`PP_<STORE>_STORE=data`), the way back is `npm run cutover -- back`, which builds new SQLite files from the MySQL rows: [MYSQL_ON_VPS.md](MYSQL_ON_VPS.md), "Going back" (tests/backend/rollback.test.ts, E2E-350).

## Things the tool refuses on purpose

- A legacy file that does not yet have a lazily created column (ivr_call.dialect). `plan` and `run` refuse and say so; `prepare` adds the column (E2E-432 and E2E-433).
- A survey store whose wording triggers would reject a frozen survey: this is why the triggers are taken off for the load. They are back before verification, and the test proves the guards still reject a change afterwards.
- A run without the window, without `--yes`, or against a target that is not empty.

## Rehearsal numbers (synthetic, laptop only, MySQL 8.4 in a local container)

| store | rows | copy | verify |
| --- | ---: | ---: | ---: |
| identity | 9 | 53-66 ms | 34 ms |
| issues | 40 | 35-38 ms | 16-22 ms |
| survey | 19 | 103-183 ms | 27-34 ms |
| audit | 35 | 19 ms | 5 ms |

Two runs (the second after `wipe`). The rows are a handful per table on purpose; these numbers only show that the steps work and are not a forecast.
