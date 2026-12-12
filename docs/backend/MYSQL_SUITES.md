# Suites on MySQL (S-271)

## The command

```
npm run db:mysql:up                                   # local MySQL 8.4 on port 3307 (docker-compose.dev.yml)
MYSQL_TEST_URL=mysql://root:pp_root@127.0.0.1:3307 npm run test:mysql
```

`scripts/test-mysql.ts` runs `tests/backend` and `tests/civic/jobs.lease.test.ts` (the two places with suites that take `MYSQL_TEST_URL`) one file at a time with vitest, then lists any `pp_*` database a suite left behind (`MYSQL_TEST_STRICT_LEAKS=1` turns a leak into a failing exit code). Every suite creates its own throw-away database and drops it. Without `MYSQL_TEST_URL` the command stops with exit code 2; the same suites still run on SQLite alone through `npm run test:backend`, with the MySQL halves skipped.

## What this proves, and what it does not

Proved: every repository that has been ported to the data layer (`server/data/repos`, the survey, identity, issues and audit schemas, the migration runner, the copy and the cutover tool) behaves the same on SQLite and MySQL 8.4, including the concurrency cases (last quota place, simultaneous panel decisions, a repeated credential request, two servers running a job).

NOT proved, and not claimed:

- **The application on MySQL.** The running server, the routes and every test outside `tests/backend` use the legacy SQLite stores. 38 source files still read them directly (`tests/backend/legacy-sync-db-files.json` is the list, and `tests/backend/syncDbGuard.test.ts` fails when a new one appears). Until those are ported, "all suites on MySQL" is not possible and this command does not pretend otherwise. The files still on the list include `server/civic/consultations/*` (registry, feedback, report, staff, analysis, schema, about 90 SQL sites), `server/civic/identity/service.ts` and `enrolment.ts`, `server/civic/issues/service.ts`, `public.ts` and `media.ts`, `server/civic/core/*`, geography, scope, notifications, households, representatives, the assisted store and the IVR call store.
- `tests/civic`, `tests/api`, `tests/history`, `tests/security` and the Playwright specs run on SQLite. They are the guard for behaviour; the `tests/backend` suites are the guard that the ported repositories match them on MySQL.
- A production-like MySQL (TLS, separate users per store, replicas). The container is a single local server with a root user; the grants of docs/backend/DB_SECURITY.md are tested separately in `tests/backend/dbSecurity.test.ts`.

## CI

`.github/workflows/ci.yml` runs these suites twice, each time against its own MySQL 8.4 service:

- job `mysql` (`data layer on MySQL 8.4`): `npm run test:mysql` with `MYSQL_TEST_STRICT_LEAKS=1`, so a left-over database fails the build.
- job `checks`: `npm run test:mysql` again, writing `vitest-mysql.json`. The story tracker gate reads it next to `vitest.json` (made without MySQL), so a tagged MySQL test of a `done` story has to have passed here.

The earlier `mysql` job (`tests/backend` only) has run and passed on GitHub. The `npm run test:mysql` form and the second run in `checks` have not run on GitHub yet.

Not run anywhere in CI: the dump and restore tests that also need `MYSQL_TEST_CONTAINER` (`tests/backend/mysqlBackup.repo.test.ts` and the MySQL part of `tests/civic/media.backup.test.ts`).

## Load on the civic read paths (proposed, not agreed)

`npm run load:civic` (scripts/load/civic-hot.ts) starts the application on a free local port with SQLite stores and reads four public paths (the surveys list, the registry log, the consultations list, the geography search) with 50 connections for 8 seconds each, each request from its own forwarded address so the per-IP route limits do not bind. It passes when there is no 5xx, no connection error and no timeout. The printed p95 is compared with a PROPOSED budget of 250 ms; nobody has agreed that budget and it was not measured on any machine but a developer laptop in dev mode (`tsx`, not the built bundle) on an empty store. Treat the figures as a way to compare two runs on the same machine, not as capacity.

In CI: the `unit` job (SQLite only, ubuntu-latest) runs `npm run load:civic -- --smoke` (10 connections, 2 seconds per path). That step has been added but CI has never run it, so there is no CI result to point to. It fails only on a 5xx, a connection error or a timeout; the p95 against the proposed 250 ms is printed for information and never fails the step. The exit code logic is covered by `tests/load/civic-hot.exit.test.ts`. Making the latency a gate needs an agreed budget first, measured on a production-like machine (story S-271 stays open for that). It is not part of the MySQL jobs.
