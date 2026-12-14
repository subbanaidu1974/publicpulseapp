# Suites on MySQL (S-271)

## The command

```
npm run db:mysql:up                                   # local MySQL 8.4 on port 3307 (docker-compose.dev.yml)
MYSQL_TEST_URL=mysql://root:pp_root@127.0.0.1:3307 npm run test:mysql
```

`scripts/test-mysql.ts` runs `tests/backend` and `tests/civic/jobs.lease.test.ts` (the two places with suites that take `MYSQL_TEST_URL`) one file at a time with vitest, then lists any `pp_*` database a suite left behind (`MYSQL_TEST_STRICT_LEAKS=1` turns a leak into a failing exit code). Every suite creates its own throw-away database and drops it. Without `MYSQL_TEST_URL` the command stops with exit code 2; the same suites still run on SQLite alone through `npm run test:backend`, with the MySQL halves skipped.

## The application suites with the four stores on MySQL

```
MYSQL_TEST_URL=mysql://root:pp_root@127.0.0.1:3307 npm run test:mysql:app
```

`vitest.mysql-app.config.ts` runs `tests/civic`, `tests/api` and `tests/server` with identity, issues, survey and audit on MySQL. The harness is `tests/civic/mysqlapp/`: the switched-store registry is replaced, so the async bridge answers with MySQL handles, and the audit writer points at a MySQL audit database. Each worker has its own four databases (prefix `MYSQL_TEST_PREFIX`, default `pp_`), `resetDbForTests()` empties and reseeds them before the next statement, and they are dropped after the run. `MYSQL_APP_WORKERS` (default 4) sets the number of workers. Without `MYSQL_TEST_URL` the command fails. The same files run on SQLite in `npx vitest run`.

Left out of the MySQL run, each with its reason in `tests/civic/mysqlapp/excluded.ts`:

| File | Reason |
|---|---|
| `tests/civic/audit.switch.test.ts` | It tests the start-up switch itself, which needs the SQLite audit store |
| `tests/civic/issues.readIndexes.test.ts` | SQLite `EXPLAIN QUERY PLAN` |
| `tests/civic/jobs.lease.test.ts` | Has its own MySQL half, run by `npm run test:mysql` |

Some cases inside files that do run are skipped on MySQL because their subject is SQLite itself: the old `officer_role` migration (`admin.test.ts`), the synchronous transaction and migration cases (`core.test.ts`) and the store-file and pre-split import cases (`stores.test.ts`).

The run uses one database user (root) and does not test grants; see the next section and `tests/backend/dbSecurity.test.ts` for that.

## What this proves, and what it does not

Proved: the repositories ported to the data layer behave the same on SQLite and MySQL 8.4 (`npm run test:mysql`), including the concurrency cases; and the civic application behind its routes, jobs and erasure passes the same tests with its four stores on MySQL (`npm run test:mysql:app`), apart from the exclusions above.

NOT proved, and not claimed:

- `tests/history` runs on SQLite only, on purpose. The history store is not one of the four stores (it has its own `HISTORY_DB_URL`), and these cases build throw-away SQLite files and read them by path. The same store on MySQL 8.4 (same data, same API answers, same append-only rules) is tested by `tests/backend/history.repo.test.ts`, in `npm run test:mysql`. There is no `tests/security` directory: the HTTP security cases are `tests/server/security.test.ts` (run here; it uses a stub router and no store) and the database grants are `tests/backend/dbSecurity.test.ts` (run by `npm run test:mysql`).
- A production-like MySQL (TLS, replicas, network delay). The container is a single local server.
- Speed. The real geography import (about 60,000 upserts, one statement each) takes minutes on MySQL; the two tests that run it have a longer limit there. Load is measured apart, by `npm run load:d7` (see `CAPACITY_MEASUREMENTS.md`).
- The cutover of real data (S-256) and counsel sign-off (S-277).

## CI

`.github/workflows/ci.yml` runs these suites twice, each time against its own MySQL 8.4 service:

- job `mysql` (`data layer on MySQL 8.4`): `npm run test:mysql` with `MYSQL_TEST_STRICT_LEAKS=1`, so a left-over database fails the build, then `npm run test:mysql:app` (not yet run on GitHub).
- job `checks`: `npm run test:mysql` again, writing `vitest-mysql.json`. The story tracker gate reads it next to `vitest.json` (made without MySQL), so a tagged MySQL test of a `done` story has to have passed here.

The earlier `mysql` job (`tests/backend` only) has run and passed on GitHub. The `npm run test:mysql` form and the second run in `checks` have not run on GitHub yet.

Not run anywhere in CI: the dump and restore tests that also need `MYSQL_TEST_CONTAINER` (`tests/backend/mysqlBackup.repo.test.ts` and the MySQL part of `tests/civic/media.backup.test.ts`).

## Playwright with identity, issues, survey and audit on MySQL

```
E2E_MYSQL_URL=mysql://root:pp_root@127.0.0.1:3307 npx playwright test
```

The shared web server is then `scripts/e2e-mysql-server.ts`: it drops and recreates `e2e_<port>_identity`, `_issues`, `_survey` and `_audit` on that server, copies the fresh SQLite stores into them as the cutover does, and starts the app with `PP_<STORE>_STORE=data`. The audit database is used through two users made for the run with the grants of `server/data/grants.ts`: the application user can only read and add log rows, the redaction user can blank them. A server already listening on the port is not reused. The databases stay after the run.

The `PP_*` settings exist only in that server process. Specs that start their own server (`e2e/own-server.ts`, `e2e/degraded-helpers.ts`, `e2e/ops.spec.ts`) inherit the environment of the Playwright run and **stay on SQLite**. The production bundle (`E2E_BUILT=1`) is not run this way.

CI: job `appmysql` (`e2e with civic stores on MySQL 8.4`). Its results are not read by the story tracker gate. It has not run on GitHub yet.

## Load on the civic read paths (proposed, not agreed)

`npm run load:civic` (scripts/load/civic-hot.ts) starts the application on a free local port with SQLite stores and reads four public paths (the surveys list, the registry log, the consultations list, the geography search) with 50 connections for 8 seconds each, each request from its own forwarded address so the per-IP route limits do not bind. It passes when there is no 5xx, no connection error and no timeout. The printed p95 is compared with a PROPOSED budget of 250 ms; nobody has agreed that budget and it was not measured on any machine but a developer laptop in dev mode (`tsx`, not the built bundle) on an empty store. Treat the figures as a way to compare two runs on the same machine, not as capacity.
