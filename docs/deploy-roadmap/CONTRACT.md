# Design contract: VPS setup, local pipeline, tracker

Three developers, in parallel. Edit only your own files. If the contract is wrong, tell the lead; do not change another developer's file. Nobody connects to the real server. Roadmap: `../DEPLOY_ROADMAP.md`.

## 1. File ownership

| Dev | Files |
|-----|-------|
| A (server) | `deploy/vps/vps-setup.sh` (new), `deploy/vps/app-deploy.sh`, `deploy/vps/apps/people-pulse.conf`, `deploy/vps/apps/example.conf`, `deploy/vps/server.conf` (new), `deploy/vps/ports.reserved` (new), `deploy/vps/test/container-test.sh` (new), `.gitattributes`, `docs/DEPLOY_IONOS.md` |
| B (pipeline) | `scripts/deploy.mjs` (new), `scripts/release-image.mjs`, `tests/lib/deploy-pipeline.test.ts` (new), `tests/lib/release-image.test.ts`, `package.json`, `.gitignore` |
| C (tracker) | `tools/deploy-tracker/server.mjs`, `tools/deploy-tracker/index.html`, `tests/tooling/deploy-tracker.test.ts` (all new) |

Nobody edits `docs/DEPLOY_ROADMAP.md`, `docs/deploy-roadmap/*`, the compose file, `staging.env.example`, `.github/`, `pull-and-deploy.sh` or `deploy/vps/systemd/` (the pull timer is not used or installed in this design; A says so in `DEPLOY_IONOS.md`).

## 2. Two sources of files

- **App code** (image, compose file, env example): from GitHub, `REPO_URL` at `origin/<BRANCH>` (main). Never from the local working folder.
- **Server tooling** (`vps-setup.sh`, `app-deploy.sh`, `ports.reserved`, `apps/*.conf`, `server.conf`): from the local checkout that runs the pipeline. The run records its commit and whether it is dirty.

`core.autocrlf` is true on this machine: everything sent to the server must be converted to LF.

## 3. Settings files

`deploy/vps/server.conf` (read only by the pipeline):

```
HOST=74.208.113.137
SSH_USER=root
SSH_PORT=22
SSH_KEY=~/.ssh/dfa_ionos
```

`deploy/vps/ports.reserved`, one `<port> <app-name>` per line, `#` comments allowed: `3190 deals4americans`, `4195 deals4americans`, `3200 people-pulse`.

App conf: the existing keys plus the following. The file name must equal `APP_NAME`.

| Key | Used by | Default |
|-----|---------|---------|
| `SOURCE` = `git` or `upload` | server and pipeline | `git` |
| `CONTAINER_PORT` | pipeline smoke test | `3000` |
| `SMOKE_ENV` (space separated `K=V`) | pipeline | empty |
| `SMOKE_PATHS` (space separated) | pipeline | `HEALTH_PATH` |
| `SMOKE_MEMORY` | pipeline | `384m` |
| `SMOKE_MAX_MB` | pipeline | `300` |
| `CI_WORKFLOW` | pipeline | `ci.yml` |

`app-deploy.sh` must accept (and ignore) the pipeline-only keys. Values may contain `=`. The pipeline gives each `GEN_SECRETS` name a random throwaway value in the smoke test.

`people-pulse.conf` changes (everything else stays):

```
SOURCE=upload
APP_DIR=/opt/apps/people-pulse
ENV_FILE=/opt/apps/people-pulse/deploy/staging.env
BUILD=0
IMAGE=people-pulse:staging
MIN_FREE_MB=500
OTHER_SITES=
CONTAINER_PORT=3000
SMOKE_ENV=NODE_ENV=staging PORT=3000 SERVE_BUILT=1 CIVIC_ALLOW_DEMO=1 TRUST_PROXY=1 APP_URL=https://teluguvoter.com
SMOKE_PATHS=/healthz / /api/v1/degraded
SMOKE_MEMORY=384m
SMOKE_MAX_MB=300
CI_WORKFLOW=ci.yml
```

The image repository is `IMAGE` without its tag; releases are tagged `<repo>:<sha12>`.

## 4. Remote layout

```
/opt/vps/                     vps-setup.sh, app-deploy.sh, ports.reserved, apps/<app>.conf
/opt/apps/<app>/              APP_DIR
  releases/<sha12>/           upload: COMPOSE_FILE and ENV_EXAMPLE at their repo paths, plus REVISION (full sha)
  deploy/docker-compose.staging.yml, deploy/staging.env.example    installed from the release
  deploy/staging.env          secrets: made on the server, mode 600, never uploaded, printed or replaced
  release.env                 CURRENT_IMAGE, CURRENT_REVISION, PREVIOUS_IMAGE, PREVIOUS_REVISION, DEPLOYED_AT
```

Compose files must need nothing from the repository besides the two uploaded files.

## 5. Dev A: server

### `vps-setup.sh check|plan|apply|install-tools`

- `check`: reports, changes nothing, exit 0 only if everything is in place. `plan`: prints actions in order, changes nothing. `apply`: idempotent, prints `ok`, `changed` or `would` per item; a second run changes nothing. `install-tools`: only copies its sibling `vps-setup.sh`, `app-deploy.sh`, `ports.reserved` and `apps/*.conf` into `/opt/vps` (dirs 755, files 644, LF). Exit 1 on a blocker, 2 on bad usage.
- Blockers, tested before any change: not root; not Ubuntu 24.04 or newer; not x86_64; SSH `ForceCommand` for root (`sshd -T -C user=root,host=localhost,addr=127.0.0.1`) or a `command=` entry in root's `authorized_keys` (report it, stop, touch nothing); SSH port cannot be determined; `/etc/docker/daemon.json` exists with different content.
- `apply`, in order:
  1. apt: `docker.io docker-compose-v2 nginx certbot openssl curl ufw unattended-upgrades ca-certificates`. No other installers or repositories.
  2. ufw: allow every port from `sshd -T` and the one in `$SSH_CONNECTION` **first**, then 80 and 443, default deny incoming, then enable. Never reset existing rules.
  3. `/swapfile` 2G (only if no swap is active and there is disk space), one fstab line, `vm.swappiness=10`.
  4. docker `daemon.json`: `json-file`, `max-size` 10m, `max-file` 3. Restart docker only if the file changed.
  5. `/etc/apt/apt.conf.d/20auto-upgrades` on (no automatic reboot).
  6. nginx: own site `00-reject-unknown` (port 80 `return 444`, port 443 `ssl_reject_handshake on`, both `default_server`), remove only the `sites-enabled/default` link, `nginx -t` before reload, restore on failure.
  7. `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx` (mode 755); `certbot.timer` enabled.
  8. `/opt/apps`, `/var/www/html`, then `install-tools`. Enable docker and nginx.
- No new users, no sshd changes.
- Test switch: `VPS_SETUP_CONTAINER=1`, honored only when `/.dockerenv` exists, prints but skips `ufw`, `swapon` and `systemctl` actions.

### `app-deploy.sh <conf> check|plan|up|down|rollback|release [--from <dir>] [--image <ref>]`

The two-argument form keeps working, as do `SOURCE=git` and all current safety checks.

- `--from` (`plan`, `up`; `SOURCE=upload`): must be a directory directly under `$APP_DIR/releases/`. Step 2 copies `COMPOSE_FILE` and `ENV_EXAMPLE` from it into `APP_DIR`; no git. Reject absolute paths or `..` in those two settings. Without `--from`, `up` reuses the installed files and `CURRENT_IMAGE`, and stops if there is none.
- `--image` (`BUILD=0`): the image to run; it must already be on the server in upload mode (no pull).
- `release.env` is written once the new containers are healthy. Redeploying the current image leaves `PREVIOUS_*` unchanged.
- If the new containers are not healthy and a current release exists, restore its files and image, warn that migrations may have run, exit 1.
- `rollback`: needs `PREVIOUS_IMAGE` present; restores its release files, starts it, waits for health, swaps current and previous. nginx is not touched.
- `release`: prints `release.env` (nothing if absent), exit 0. It holds no secrets.
- After success keep only the current and previous `releases/` dirs and `<repo>:<sha12>` images of **this** app.
- Preflight also fails if `PORT` is reserved for another app in `ports.reserved`, or another conf in the same directory uses the same `PORT` or `DOMAIN`. `git` is required only for `SOURCE=git`.
- One lock (`flock`) for `up` and `rollback` across all apps.

### Acceptance (no server)

`deploy/vps/test/container-test.sh`, run from PowerShell at the repo root:

```
docker run --rm -v "${PWD}/deploy:/src:ro" ubuntu:24.04 bash /src/vps/test/container-test.sh
```

It works on an LF copy of `/src`, uses `VPS_SETUP_CONTAINER=1` and `SSH_CONNECTION="198.51.100.1 5000 203.0.113.1 22"`, and exits non-zero on any failure. It must show: `plan` changes nothing; `apply` twice, second run unchanged; `nginx -t` passes; SSH is allowed before enable; ForceCommand blocks with nothing changed. With stub `docker`, `certbot`, `systemctl`, `curl`, `ss`, `getent`: first `up --from`, second release, `rollback`, unhealthy release restores the old one, secrets unchanged across runs and absent from all output, a reserved port is refused.

## 6. Dev B: pipeline

### CLI

`package.json`: `"deploy": "node scripts/deploy.mjs"`, `"deploy:tracker": "node tools/deploy-tracker/server.mjs"`. `.gitignore`: `.deploy/`. No new dependencies.

```
npm run deploy -- <command> [--app <name>] [--ref origin/<branch>] [--dry-run] [--host h] [--key path]
```

| Command | `--app` | Stages, in order |
|---------|---------|------------------|
| `server-check`, `server-plan`, `server-apply` | no | `connect`, `server-setup` |
| `deploy` | yes | `connect`, `fetch`, `ci`, `build`, `smoke`, `transfer`, `upload`, `server-deploy`, `verify` |
| `rollback` | yes | `connect`, `server-rollback`, `verify` |
| `verify` | yes | `verify` |

`--dry-run` is for `deploy` only: runs `fetch`, `ci`, `build`, `smoke`, marks the rest `skipped`, never starts ssh. Exit 0 ok, 1 a stage failed (later stages stay `pending`), 2 usage. Validate every value that reaches a shell or ssh command against a strict pattern.

### Stages

- SSH always: `-o StrictHostKeyChecking=yes -o BatchMode=yes -o IdentitiesOnly=yes -o PreferredAuthentications=publickey -o PasswordAuthentication=no -o ConnectTimeout=15 -o ServerAliveInterval=30 -i <key> -p <port>`. Expand `~` with `os.homedir()`.
- `connect`: run `printf %s PPOK-<random hex>`; stdout must equal it exactly. Otherwise stop and say a forced command or session gate may be in the way; never work around it. On a host key error, explain how to verify the new fingerprint in the IONOS console; never edit `known_hosts`. For `deploy` and `rollback` also require `docker version` on the server, else say to run `server-apply`.
- `server-setup`: send the tooling as a tar on stdin: `d=$(mktemp -d) && tar -xf - --no-same-owner -C "$d" && bash "$d/vps-setup.sh" <check|plan|apply>; rc=$?; rm -rf "$d"; exit $rc`. Build the tar from an LF-converted temp copy with the system `tar` (`--format=ustar`, set `cwd`, no `C:\` arguments).
- `fetch`: own bare clone in `.deploy/repos/<app>.git`, fetch, resolve the ref to a sha. Fail if `COMPOSE_FILE` or `ENV_EXAMPLE` is missing at that sha.
- `ci`: unauthenticated GitHub API, `actions/workflows/<CI_WORKFLOW>/runs?head_sha=<sha>`, generic User-Agent. `green` is `ok`; `red`, `pending`, `unknown` are `warn`. Never blocks.
- `build`: temporary worktree of the sha (removed afterwards), `docker build --platform linux/amd64 --provenance=false`, revision label, tag `<repo>:<sha12>`.
- `smoke`: reuse `smokeTest` from `release-image.mjs`, parameterised from the conf. `npm run release:image` and the existing exports keep their behaviour.
- `transfer`: `docker save | gzip | ssh 'gunzip | docker load'` (reuse the existing code); fail if either side fails; then `docker image inspect` the tag on the server.
- `upload`: tooling as above with `vps-setup.sh install-tools`; release files from `git -c core.autocrlf=false -c core.eol=lf archive <sha> <COMPOSE_FILE> <ENV_EXAMPLE>` plus `REVISION` into `<APP_DIR>/releases/<sha12>/`.
- `server-deploy`: `bash /opt/vps/app-deploy.sh /opt/vps/apps/<app>.conf up --from <APP_DIR>/releases/<sha12> --image <repo>:<sha12>`, then `... release` to record `previousImage`.
- `server-rollback`: `... rollback`, then `... release`.
- `verify` (from this machine, certificate validated, redirects not followed): `https://DOMAIN HEALTH_PATH` 200; `http://DOMAIN/` 301 to https; with `WWW=1`, `https://www.DOMAIN/` 308 to the apex; each `BLOCK_PATHS` entry 404.

Note: `scripts/check-docs.ts` scans `scripts/` for environment variable reads. Do not read new ones.

### Acceptance (no server)

`npx vitest run tests/lib/deploy-pipeline.test.ts tests/lib/release-image.test.ts`, `npm run lint`, `npm run lint:eslint`, `npm run check:docs`, and `npm run deploy -- deploy --app people-pulse --dry-run` with Docker Desktop (needs dev A's conf; until then use the values in section 3). Unit tests inject a fake command runner and cover: argument and conf parsing, ssh options, stage lists, probe mismatch stops the run, dry run never calls ssh, a failed stage is recorded and stops, CI result mapping, status file shape.

## 7. Status files

### Roadmap: `docs/deploy-roadmap/status.json` (committed; edited by hand, never by the pipeline)

```
{ "schema": 1, "app": string, "domain": string, "updated": "YYYY-MM-DD",
  "phases": [ { "id": string, "title": string, "tasks": [ {
      "id": string, "title": string,
      "owner": "pipeline" | "agent" | "owner",
      "status": "todo" | "doing" | "done" | "blocked",
      "note": string?,
      "link": { "command": string, "stage": string }? } ] } ],
  "flags": [ { "id": string, "title": string, "text": string } ] }
```

### Runs: `.deploy/status/<app>.json` (written by B, read by C; server commands use `_server.json`)

```
{ "schema": 1, "app": string,
  "runs": [ {                       // newest first, at most 20
    "id": "<UTC yyyymmddThhmmssZ>-<command>", "command": string, "dryRun": boolean,
    "ref": string|null, "revision": string|null, "image": string|null, "previousImage": string|null,
    "toolsRevision": string|null, "toolsDirty": boolean,
    "ci": "green"|"red"|"pending"|"unknown"|null,
    "startedAt": ISO, "finishedAt": ISO|null,
    "status": "running"|"ok"|"failed",
    "stages": [ { "id": string, "status": "pending"|"running"|"ok"|"warn"|"failed"|"skipped",
                  "startedAt": ISO|null, "finishedAt": ISO|null, "detail": string } ] } ] }
```

Write after every stage change, atomically (temp file and rename, retry on Windows `EPERM`). `detail` is one line, at most 300 characters, never a secret or an env value.

## 8. Dev C: tracker

`node tools/deploy-tracker/server.mjs [--port 4600] [--roadmap <file>] [--status-dir <dir>]`. Defaults are resolved from the repo root (relative to the script): `docs/deploy-roadmap/status.json`, `.deploy/status/`.

- Node built-ins only; listens on `127.0.0.1` only (no option to change it); rejects other `Host` names; GET and HEAD only; serves only `/` and `/api/status`.
- `/api/status` returns `{ generatedAt, roadmap, runs: { "<file name>": <run file> }, errors: [string] }`. A missing status dir is normal; an unreadable file becomes an entry in `errors`, never a crash.
- Derived status, done on the server: for a task with `link` and owner not `owner`, take the newest run with that `command` whose linked stage is not `pending` or `skipped`: `ok` or `warn` gives `done`, `running` gives `doing`, `failed` gives `blocked`. Otherwise keep the file's value.
- Page: one self-contained file (inline CSS and JS, no external requests), polls every 3 s. Shows phases and tasks with status (text, not color alone) and owner, progress counts, the latest run per app with stage results, details, commit, CI and dry-run marker, earlier runs briefly, and the counsel flags. Render data with `textContent` only. Light and dark by `prefers-color-scheme`; no horizontal scroll at 360 px.
- Export `createTrackerServer({ roadmap, statusDir })` (returns an unstarted `http.Server`) and `deriveStatus(roadmap, runsByFile)` for tests.

### Acceptance

`npx vitest run tests/tooling/deploy-tracker.test.ts` (derivation, routes, bad JSON, foreign Host, unknown path), `npm run lint:eslint`, and a look in a browser in light, dark and 360 px with a sample `--status-dir` kept in the scratchpad, not committed.
