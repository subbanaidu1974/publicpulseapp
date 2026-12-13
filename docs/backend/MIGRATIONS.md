# Database migrations: policy, drift check and manual repair (S-249)

This covers the data-layer migrations (`server/data/migrate.ts`). The older SQLite runner in `server/civic/core/stores.ts` is unchanged until cutover.

## Rules
1. Never edit an applied migration. The runner stores a sha256 of each applied migration's SQL and stops on a difference.
2. Expand, then contract. One migration either creates or adds, or drops or renames, never both. `policyViolations()` (`server/data/policy.ts`) checks the SQL text and `tests/backend/migrationPolicy.test.ts` runs it over the data-layer migration lists. Order of release: expand migration, deploy code that uses the new shape, and in a later release a contract migration.
3. Write MySQL expand steps so they can run again (`CREATE TABLE IF NOT EXISTS ...`). MySQL commits each DDL statement on its own, so a failed migration is not rolled back. Running the job again finishes it: a statement that fails only because its object already exists (or is already gone) is passed over. A rename cannot run again, so do not use one.

## A change to a store (identity, issues, survey, audit) (S-256)

A SQLite migration reaches no store that runs on MySQL, so each one needs a MySQL counterpart in the same change:

1. Register the SQLite migration as usual.
2. Append an entry to `UPGRADES[<store>]` in `server/data/schema/upgrades.ts`: the SQLite id, the sha256 of its SQL (the failing test prints what differs; `checksumOf` computes it), and `schema` (MySQL DDL) and/or `rows` (one data statement per array item), or `none` with the reason. `npm run backend:schema` style output (`npx tsx scripts/<store>-mysql-schema.ts`) shows how the translator writes a table today. A new survey trigger also needs its twin in `SURVEY_MYSQL_TRIGGERS`.
3. Run `tests/backend/schemaUpgrades.test.ts`, with `MYSQL_TEST_URL` for the MySQL part.

The job numbers them after the baseline (`<store>_mysql_002_<sqlite id>`, and `..._rows`). Entries are append-only and never edited, like every migration. The baseline files (`*.mysql.sql`) are frozen.

* `rows` runs in one transaction with its record. On a database that is being created (no migration applied yet) it is only recorded, before any other migration runs, because the rows come from the SQLite copy. A database that was prepared by an earlier release and not yet copied into does run it; if that leaves rows in an empty target, `cutover plan` refuses and `cutover wipe` clears them.
* `schema` follows the MySQL rules above: each statement commits by itself.
* The test compares tables, column order, index names and trigger names without MySQL. It cannot tell whether column types, constraints or row statements are right: review those, and rehearse against a copy.

## Schema drift check
```
DB_DRIFT_URL=mysql://checker:...@host:3306/pp_identity \
DB_DRIFT_REFERENCE_URL=mysql://root:pp_root@127.0.0.1:3307 \
npm run db:drift -- identity
```
Exit code 0: no drift. 1: drift, with every object listed. 2: the check itself could not run.

How it works: the migrations of the named schema are run into a throw-away database on the reference server, and `information_schema` of that database is compared with the live one (tables, columns, indexes, check constraints, foreign keys, triggers, views), plus the `migrations` table (pending, edited and unknown ids). The live database is only read.

Limits:
- The reference server should run the same MySQL version as the live one. Different versions can print the same definition differently.
- The checking user must see every object: MySQL hides what a user has no privilege on, and triggers need the TRIGGER privilege. A user with too few privileges shows false "missing" lines.
- Grants, users, server variables and stored routines are not compared.
- Schemas known to the script are listed in `scripts/db-drift.ts`.

## When a MySQL migration fails half way
The run stops with `migration <id> failed: <reason>`. The id is not recorded in `migrations`, but statements before the failing one are already committed.

1. Do not start the application on the new release. The previous release still works if the failed migration was an expand step.
2. Run the drift check against the database. The failed migration shows as pending. Because the reference database is built from all migrations, what the failed run did NOT create is listed as missing (or defined differently), and what it did create is not listed.
3. Read the failing statement and fix the cause (privilege, disk, a duplicate value that blocks a unique index, a lock timeout).
4. Choose one:
   - If every statement before the failure is safe to run again (`IF NOT EXISTS`), run the migration again.
   - Otherwise undo exactly the committed statements by hand (drop the new empty table, column or index), then run again. Never drop an object that held data before this migration.
   - If the migration text itself is wrong and it was never recorded as applied on any database, correct it and run again. If it was applied anywhere, leave it and add a new migration.
5. Never insert the row into `migrations` by hand to "skip" a failure: the schema would then differ from the code with nothing to show it except this drift check.
6. Run the drift check again and expect exit code 0.

Take a backup before any manual DDL on a database with real data.

## Status
Checked on SQLite and on a local MySQL 8.4 container. The CI job that runs these tests against MySQL (`.github/workflows/ci.yml`) has never run, because nothing has been pushed.
