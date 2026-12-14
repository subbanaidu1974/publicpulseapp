# Deployment guide

Scope: running People Pulse (one Node process, SQLite for civic data, static bundle) on a single host or container. Stories S-69 (this guide, Dockerfile), S-67 (health/metrics), S-68 (backups), S-72 (migrations). Docker was not available in the authoring environment: the Dockerfile and compose file are covered by static tests (`tests/ops/docker.test.ts`) and the same built bundle is smoke-tested without Docker (`e2e/ops.spec.ts`), but the authors have not run a real `docker build`. Do that first in your pipeline.

## 1. What a production start requires (read this first)

`NODE_ENV=production` (or `CIVIC_ENV=production`) turns on the startup guards in `server/civic/guards.ts` (`assertProductionSafe`). The process **refuses to start** (exit 1, message "civic refuses to start in production: ...") while any of these hold:

| Guard | Fix |
|---|---|
| Dev key provider is the only key source | Install an HSM/KMS `KeyProvider` with `setKeyProvider` (contract in `server/civic/core/index.ts`). `CIVIC_DEV_MASTER_KEY` is not acceptable in production. |
| Dev SMS provider installed | `setSmsProvider` with a DLT-registered sender. |
| Number-intelligence dev fixtures active | `setNumberIntelligence` with a real adapter. |
| `CIVIC_EXPOSE_DEV_OTP=1` | Unset it. |
| Dev mail provider installed (officer e-mail confirmation) / `CIVIC_EXPOSE_DEV_MAIL=1` | `setMailProvider` with a real adapter (none ships yet; `docs/PROVIDERS.md` 2b); unset the flag. |
| Demo data provenance in `data/generated` | Run the real data pipeline (`npm run pipeline:all`), or set `CIVIC_ALLOW_DEMO=1` on a staging box only. |

Also required by the code paths, not by the start-up guard: `CIVIC_BACKUP_KEY` (backups refuse to run in production without it), `CIVIC_IVR_WEBHOOK_SECRET` or `CIVIC_IVR_ALLOWED_IPS` (IVR webhooks answer 401 in production without them), and `TRUST_PROXY` when behind a proxy.

The real adapters do not exist in this repository yet, so **a literal production start currently refuses by design**. `e2e/ops.spec.ts` asserts that ("NODE_ENV=production refuses to start on dev stand-ins"). For a staging environment that is explicitly allowed to use dev stand-ins:

```
NODE_ENV=staging SERVE_BUILT=1 CIVIC_ALLOW_DEMO=1 node dist/server.cjs
```

`SERVE_BUILT=1` serves the `dist/` bundle without Vite. Never expose a staging box that holds real resident data.

## 2. Hosting: India region, TLS

Per `docs/DESIGN_2028.md` section 2, storage is India-region with encryption at rest and in transit. Practical guidance:

- Host in an Indian region (for example Mumbai or Hyderabad on the major clouds, or an Indian provider). Keep the database volume, media, backups and anchor sink in the same region. Cross-border copies of backups need counsel review (DPDP Act, **[VERIFY]**).
- Encrypt the volume at rest (cloud-provider disk encryption) in addition to the app's field-level encryption and the encrypted backups.
- Terminate TLS at a reverse proxy or load balancer (Caddy, nginx, or the cloud LB) with TLS 1.2+ and automatic certificate renewal. Redirect HTTP to HTTPS. The app sets HSTS only when it sees `X-Forwarded-Proto: https`, so the proxy must send that header.
- Put a CDN in front of the static assets and the read-only public API for count day (design target: read-heavy, cache public result pages). `/api/v1` responses already carry `Cache-Control` and `ETag`.
- Do not expose `/metrics` publicly (section 5). Expose `/healthz` and `/readyz` to your load balancer and monitor only.

## 3. Reverse proxy and TRUST_PROXY

Behind a proxy every request appears to come from the proxy's address, which breaks per-IP rate limits and network OTP limits. Set `TRUST_PROXY` to the number of proxy hops you control (usually `1`). Never set `TRUST_PROXY=true` when the app is reachable directly from the internet, because clients could then spoof `X-Forwarded-For`.

Minimal nginx location (adapt):

```
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Request-Id $request_id;   # optional: the app honours a safe inbound id and returns it
  client_max_body_size 4m;                      # the civic media route accepts larger JSON than the 64kb default
}
```

## 4. Container

```
docker build -t people-pulse .
docker run --rm -p 3000:3000 --env-file .env -v pulse-data:/var/lib/pulse people-pulse
# or
cp .env.example .env   # edit
docker compose up -d --build
```

- Multi-stage on `node:24-bookworm-slim` (engines are `>=22.13`; `node:sqlite` needs 22.5+). Production dependencies only; Vite is loaded lazily and only in dev.
- Runs as the non-root `node` user. The healthcheck calls `/healthz`.
- All state is under `/var/lib/pulse` (one volume): the four store files `civic.identity.db`, `civic.issues.db`, `civic.survey.db`, `civic.audit.db` (and WAL files; a pre-split `civic.db` is imported once and kept read-only as a backup; `docs/STORES.md`), `media/`, `anchors/audit-anchors.jsonl`, `backups/`. Back the volume up at the infrastructure level as well, and keep the anchor file somewhere an attacker with the DB cannot rewrite (see `docs/THREAT_MODEL.md`).
- Run one replica while any store is on SQLite (the default, and every deployment today). Several replicas need every store on MySQL: sections 8 to 11.
- The image contains `dist/scripts/backup.cjs` and `dist/scripts/restore-drill.cjs`: `docker compose exec app node dist/scripts/backup.cjs`.

## 5. Observability endpoints

| Endpoint | Purpose | Exposure |
|---|---|---|
| `GET /healthz` | Liveness: the process answers. | Load balancer, monitors. |
| `GET /readyz` | Readiness: DB reachable, no pending or drifted migrations, audit chain not alarming, data provenance. 503 when not ready. | Load balancer (use it for traffic), monitors. |
| `GET /metrics` | Prometheus text: request counts and latency by route class, job runs/failures, audit alarm, readiness. | Loopback only, or `Authorization: Bearer $METRICS_TOKEN`. A request carrying `X-Forwarded-For` is never treated as loopback. |

Logs are JSON lines on stdout (one object per line) with `ts`, `level`, `msg`, `reqId`. Phone numbers, OTPs, PINs, tokens and e-mail addresses are redacted before they are written. `LOG_LEVEL` changes verbosity. Alert on: `/readyz` non-200 for more than 2 minutes; `pulse_audit_chain_alarm == 1` (page immediately; see `docs/BREACH_RUNBOOK.md`); `pulse_job_last_ok == 0`; a rising 5xx share of `pulse_http_requests_total`.

## 6. Environment checklist

Every variable the code reads is documented in `.env.example` (enforced in CI by `npm run check:docs`). Before go-live confirm:

- [ ] `NODE_ENV=production`; no `CIVIC_EXPOSE_DEV_OTP`, `CIVIC_DEV_MASTER_KEY`, `CIVIC_ALLOW_DEMO` or `CIVIC_ALLOW_DRIFT`.
- [ ] `TRUST_PROXY` matches the real proxy hop count; HTTPS enforced at the proxy.
- [ ] `CIVIC_DB`, `CIVIC_MEDIA_DIR`, `CIVIC_AUDIT_ANCHOR_FILE`, `CIVIC_BACKUP_DIR` on the persistent volume.
- [ ] `CIVIC_BACKUP_KEY` set, escrowed (docs/RUNBOOK.md), and a restore drill passed this month.
- [ ] `CIVIC_IVR_WEBHOOK_SECRET` and/or `CIVIC_IVR_ALLOWED_IPS` set.
- [ ] `METRICS_TOKEN` set if Prometheus scrapes over the network.
- [ ] `FORECAST_BLACKOUT` ready for the legally required silence period.
- [ ] Real data in `data/generated` (provenance not "demo").
- [ ] Release gate (`docs/RELEASE_GATE.md`) signed off for any election-adjacent survey.

## 7. Upgrades, migrations, rollback

Migrations run at startup. Each applied migration stores a sha256 of its SQL; the server refuses to start if an applied migration's SQL changed (never edit an applied migration, add a new one). When migrations are pending on a non-empty database a copy is written first to `<db dir>/backups/pre-migrate-<timestamp>.db` (newest 5 kept). Rollback procedure: `docs/RUNBOOK.md`.

That is today's single server on SQLite. Sections 8 to 11 are for the MySQL set-up and several servers, which do not exist in production yet.

## 8. Several app servers and the migration job (S-275)

**Status, said plainly.** Identity, issues, survey and audit data can run on MySQL (`PP_<STORE>_STORE=data`, one-way, off by default, `docs/backend/MYSQL_ON_VPS.md`), and so can the content, history, shared and idempotency stores (section 10). Three servers with everything on MySQL have been run, updated and rolled back on one developer machine (section 11). No server anyone uses runs more than one replica: hosting, provider and budget are not decided (S-246). **A deployment with any store on SQLite must stay at one replica**, because each server would hold its own copy of the data.

What several servers need beyond the databases:

- the same key material (`CIVIC_DEV_MASTER_KEY` on staging; a shared key provider in production), or one server cannot read what another wrote;
- one copy of the two records of the store switch (`PP_STORE_CUTOVER_MARKER`, `PP_AUDIT_CUTOVER_MARKER`) and of the audit anchors, on storage every server sees;
- a shared object store for media. The local-folder store is for development; the rehearsal shares one volume, which only works on one machine;
- synchronised clocks (job leases and the shared limiter use each server's time).

Still per server: the survey respond limiter (in memory, owner decision), the OTP smoothing queue, circuit breakers and concurrency caps. There is no Redis (owner deferred it).

**The migration job.** `npm run db:migrate` (`scripts/db-migrate.ts`; in the image `node dist/scripts/db-migrate.cjs`) brings each MySQL database to the current migrations and exits. The servers do not migrate MySQL themselves. It reads one variable per database, `PP_MIGRATE_<NAME>_URL`, with NAME one of `IDENTITY`, `ISSUES`, `SURVEY`, `AUDIT`, `SHARED`, `CONTENT`, `HISTORY`, `IDEMPOTENCY`, the user in it having DDL rights on that database (the application users do not, `docs/backend/DB_SECURITY.md`); `PP_MIGRATE_<NAME>_PASSWORD` replaces the password, `PP_DB_TLS_CA` names the CA file. A database with no variable is skipped by name.

- Each database is migrated under its own advisory lock (`GET_LOCK('pp_migrate:<name>')`), so two jobs started together take turns and the second finds nothing to do.
- It stops at the first failure and lists the databases it did not reach. Drift (an applied migration edited afterwards) is refused, never repaired.
- `--status` only reports and exits 1 when something is pending; `--only identity,issues` limits the run. Exit codes are in the header of the script.
- A failed MySQL migration cannot be rolled back (MySQL commits DDL as it goes): read `docs/backend/MIGRATIONS.md` for the manual fix, correct the migration, run the job again.
- Tested: on SQLite (apply once, second run empty, status, drift, stop at failure, usage errors). The MySQL test (two jobs at the same moment, each migration applied once) is written and runs when `MYSQL_TEST_URL` is set; see the handover for whether it was run.

**Compose for several servers.** `docker-compose.replicas.yml` runs `migrate` once, then `app` (three replicas, health check on `/readyz`) behind an nginx (`deploy/nginx.replicas.conf`). It validates with `docker compose config` and has never been started; the file that has been run is `deploy/docker-compose.rehearsal.yml` (section 11), and it lists every setting a replica needs.

**In the deploy pipeline.** For an app whose settings file has `DB_COMPOSE_FILE` (People Pulse: `deploy/docker-compose.mysql.staging.yml`), and only once a `PP_<STORE>_STORE=data` line is in its settings file, `app-deploy.sh up` asks the new image whether the databases are behind (`db-migrate --status`) before it replaces the app. If nothing is pending, nothing happens. If something is, it dumps the databases (`mysql/dump.sh`), runs `db-migrate`, then `db-users`, then deploys. It stops, with the running release untouched, when the databases cannot be asked, an applied migration was edited, the dump fails or a job fails. It never recreates the MySQL container. Test: `deploy/vps/test/db-upgrade-test.sh` (stubbed, needs no network). **Not yet run on a server or on real data** (S-256 stays open).

## 9. Rolling update

The rule that makes a rolling update possible is the one the migration runner already has: **expand, then contract**. A migration only adds (tables, columns, indexes). The code that stops using something ships one release later, and only then does a migration remove it. During an update old and new servers run together against the same schema, so every migration of a release must work with the previous release's code. A column added to a switched store must be nullable or have a default, or the previous release can neither write to the table nor start again.

1. Take a backup (`docs/RUNBOOK.md` section 1) and confirm the last restore drill passed.
2. Build the new image and tag it with the version (never `latest` in production).
3. Run the job alone: `docker compose -f docker-compose.replicas.yml run --rm migrate`. Stop if it fails; the old servers keep running untouched.
4. Replace the servers one at a time: stop one, start it on the new image, wait until `/readyz` answers 200 and the proxy shows it healthy, then the next. With plain Compose this is a loop of `docker compose up -d --no-deps --scale app=N` steps or recreating single containers; `deploy.update_config` in the file only takes effect under Swarm.
5. Watch `/metrics` (5xx share, `pulse_job_last_ok`) for ten minutes before declaring done.

**Rollback.** Because migrations only add, the previous image still works on the new schema: put the previous tag back, one server at a time, with the same health check. On a switched store the previous release accepts a database a newer release has migrated, with extra columns that are nullable or have a default. **Releases built before this check (up to 2026-12-13) compare columns exactly: after an upgrade that adds a column they cannot be restarted, so fix forward.** Do not run a down-migration; there are none. A migration that must be undone is undone by a new migration after the data was checked. If the new release wrote data the old code cannot read, restore from the backup of step 1 (`docs/RUNBOOK.md` section 4), which loses what was written since.

## 10. Environment reference for the MySQL set-up

Authoritative list: `.env.example` (every variable the code reads, enforced by `npm run check:docs`). The ones that matter for this section:

| Variable | Read by | Meaning |
|---|---|---|
| `PP_MIGRATE_<NAME>_URL`, `PP_MIGRATE_<NAME>_PASSWORD` | `db-migrate` job | DDL user of one database |
| `PP_<STORE>_STORE`, `PP_DB_<STORE>_URL`, `PP_DB_<STORE>_PASSWORD`, `PP_DB_TLS_CA` | the data layer (S-272, S-256) | switch of one store, its application user, and the CA file |
| `CIVIC_SHARED_DB_URL`, `CIVIC_SHARED_DB_POOL`, `CIVIC_RATE_STORE` | job leases, shared limits | the shared store of several servers |
| `CIVIC_IDEMPOTENCY_DB_URL` (else `CIVIC_IDEMPOTENCY_DB`) | `Idempotency-Key` | MySQL with several servers (a retry may reach another one); else its own SQLite file |
| `MEDIA_DB_URL`, `HISTORY_DB_URL` | content and history stores | these two do not read `PP_DB_TLS_CA`: with a private CA set `NODE_EXTRA_CA_CERTS` too |
| `CIVIC_ISSUES_READ_DB_URL` | public issue list and feed | optional read-only database; none exists |
| `TRUST_PROXY` | rate limits | the number of proxy hops (1 behind the nginx of the replicas file) |

Not decided and so not in this document: the MySQL provider and region, managed or self-run, the number of replicas, a secrets manager (S-246, S-272).

## 11. Health and readiness contract, shutdown, rehearsal (S-275)

**Contract between the app and whatever runs it (proxy, orchestrator, compose):**

| Probe | Answers 200 when | Use it for |
|---|---|---|
| `GET /healthz` | the process answers (`{ok, uptimeSeconds}`) | restart a container that hangs; the Dockerfile `HEALTHCHECK` |
| `GET /readyz` | database reachable, no pending or drifted migration, audit chain not alarming, data provenance, registered checks; 503 with the failing check named otherwise | put a server into or out of rotation; the compose health check; the rolling update waits for it |

Both send `Cache-Control: no-store` and are kept out of the request log. Behaviour on stop: on SIGTERM or SIGINT (`server/shutdown.ts`) the server stops accepting connections, closes idle keep-alive connections, lets requests in flight finish and exits 0; anything still open after `SHUTDOWN_GRACE_MS` (default 25 s) is cut and the exit code is 1. Keep `stop_grace_period` above it. Before this change the process ignored SIGTERM as PID 1 and was killed after the grace period, dropping requests.

**Migration job:** run once per release, before any server of that release starts (section 8). It takes a per-database advisory lock, so two jobs started together are safe; the second finds nothing to do. Servers never migrate the identity, issues, survey or audit databases; the shared and content stores still bring themselves up to date on open if their user may change the schema.

**TLS to the database:** refused at startup in production unless every connection uses TLS (`docs/backend/DB_SECURITY.md`, "Startup validation").

**Rehearsal:** `npm run deploy:rehearse` (`scripts/deploy-rehearsal.sh`, `deploy/docker-compose.rehearsal.yml`). It needs Docker, openssl, curl and node, and does this on one machine with throwaway data: builds release v1 and a v2 that carries one schema upgrade (a new column); starts a MySQL whose certificate names the host; runs the migration job twice at once over TLS, then the users job; starts one server on SQLite, copies its stores to MySQL with the cutover tool; starts three servers behind nginx with every store on MySQL; checks that a session and an `Idempotency-Key` work on every server and runs the limit test below; then, probing `/readyz` (every 100 ms) and a signed-in read (every 500 ms) through the proxy, runs the v2 migration job, restarts one server still on v1, updates one server at a time to v2 and rolls back to v1. Any answer that is not 200 fails it. `REHEARSAL_BASE_IMAGE=<image>` builds the bundles on the host and lays them over an image of the same `package-lock.json`, so nothing is downloaded.

**Status: run 2026-12-13 on a developer laptop with Docker Desktop, with `REHEARSAL_BASE_IMAGE`: passed.** Update to v2: 223 readiness probes and 91 signed-in reads, 0 failed. Rollback to v1: 165 and 71, 0 failed. Not run: the variant that builds the images from the `Dockerfile` (it was run on 2026-12-11 with the earlier script), CI, any server. Sizes are tiny, and probes are reads: a write in flight on a server that stops is not retried by the proxy.

**Shared limits under load (S-264).** `npx tsx scripts/load/shared-limits.ts` starts 2 or 3 servers on one shared store and floods them from one address; `--url` runs it against a running cluster; `--control` leaves the shared store out and must fail. Measured 2026-12-13 on the same laptop (MySQL 8.4 in Docker):

| Run | Issue export (limit 20 an hour) | Public API (120 burst + 20/s) | Sign-up codes |
|---|---|---|---|
| 3 servers, MySQL, 10 s | 20 of 80 | 319 of 9,710 (limit 320) | not run |
| 2 servers, MySQL, 30 s | 20 of 80 | 717 of 80,996 (limit 722) | not run |
| 3 servers, SQLite file, 10 s | 20 of 80 | 319 of 62,709 (limit 320) | not run |
| 3 replicas behind nginx, all on MySQL | 20 of 80 | 319 of 35,063 (limit 320) | 3 of 12 for one phone; 8 of 42 for one address (limit 10) |
| control: 3 servers, no shared store | 60 of 80 | 957 of 129,952 (limit 320) | not run |

One address has at most `burst` requests waiting for the shared store; more, or one that has waited past the time limit, get 429. The limits are exact only while the shared store answers within `CIVIC_SHARED_RATE_TIMEOUT_MS` (1 s). When it does not, each server limits by itself (never refusing everyone) and counts it in `pulse_shared_rate_fallbacks_total`: alert on that. The issue export still has its own per-server limit then; the sign-up code limits are in the identity store and refuse when it cannot answer.

**API documentation:** `npm run backend:openapi` validates the merged contract (`docs/backend/openapi.yaml` plus `openapi.routes.yaml`: version, `$ref`s, unique operation ids, path parameters, response codes, security names) and rewrites `docs/backend/api.html`, a self-contained page with no script or external file that any static host can serve; a test fails when it is stale. Where it is served is not decided (no hosting exists); `docs/backend/API_REFERENCE.md` is the Markdown form.
