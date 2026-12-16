# Deploy to the IONOS VPS (teluguvoter.com, and any other app)

The server (IPv4 `74.208.113.137`) was reset. Its nginx owns ports 80 and 443 and handles HTTPS with Let's Encrypt (certbot). Every app runs as Docker Compose on a **loopback port**, and nginx forwards its domain to it. The tasks and who does them are in `docs/DEPLOY_ROADMAP.md`.

The image is **built on the owner's computer** from GitHub `dev`, sent over SSH and only run on the server. Nothing is built or cloned there.

- App code (image, compose file, env example) comes from GitHub `origin/dev` (the `BRANCH` in `deploy/vps/apps/people-pulse.conf`), never from the local working folder.
- Server tooling (`vps-setup.sh`, `app-deploy.sh`, `ports.reserved`, `apps/*.conf`) comes from the local checkout that runs the pipeline.

## What People Pulse is here, and is not

- A **staging** site: **dev stand-ins and demo data** (`NODE_ENV=staging`, `CIVIC_ALLOW_DEMO=1`). `docs/DEPLOYMENT.md` section 1 explains why a real production start refuses to run until the real key, SMS, mail and number-check adapters and data pipeline exist.
- **Sign-up codes are not delivered** (the SMS provider is a stand-in; `CIVIC_EXPOSE_DEV_OTP` stays off on a public site).
- **No real resident data on it.**
- **Counsel items, not decided here:** the server's location (the design wants India-region storage; a cross-border copy of backups needs counsel review, DPDP Act **[VERIFY]**) and the privacy wording for embedded YouTube videos.

## Once: before the first connection (owner)

1. The reset changed the server's SSH host key. In the IONOS Cloud Panel console run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, compare it with the fingerprint your computer is shown, and only then replace the old `known_hosts` entry. The pipeline never edits `known_hosts`.
2. Confirm the public key of `~/.ssh/dfa_ionos` is authorized for `root`. Server address, user, port and key path are in `deploy/vps/server.conf`.
3. Confirm the IONOS panel firewall allows 22, 80 and 443, and take a snapshot.

## Once: prepare the server

```powershell
npm run deploy -- server-check    # what is in place; changes nothing
npm run deploy -- server-plan     # what apply would do; changes nothing
npm run deploy -- server-apply    # does it; safe to run again
```

These run `deploy/vps/vps-setup.sh`. It needs Ubuntu 24.04 or newer on x86_64. `server-apply` does, in order:

1. Installs nginx, certbot, openssl, curl, ufw, unattended-upgrades and ca-certificates with apt. A Docker whose `docker compose` already works (for example `docker-ce` from Docker's repository) is **kept**; Ubuntu's `docker.io` and `docker-compose-v2` are installed only when there is no Docker.
2. Firewall: allows the SSH port(s) **first**, then 80 and 443, denies other incoming traffic, enables ufw. Existing rules are not reset.
3. A 2 GB `/swapfile` if no swap is active and there is disk space; `vm.swappiness=10`.
4. Docker log rotation in `/etc/docker/daemon.json` (Docker is restarted only when that file is written).
5. Automatic security updates, with no automatic reboot.
6. An nginx default site that refuses requests for names no app serves.
7. Certificate renewal reloads nginx.
8. Creates `/opt/apps`, installs the tooling in `/opt/vps`, enables Docker and nginx.

It creates no users and does not change the SSH server. It stops **before changing anything** if SSH forces a command for root (a `ForceCommand` or session gate, or `command=` in `authorized_keys`), if the SSH port cannot be determined, if `/etc/docker/daemon.json` has other content, or if there is a Docker without a working `docker compose`. Do not work around a gate: decide about it yourself, in the console.

## Deploy

DNS first: `teluguvoter.com` and `www.teluguvoter.com` need A records for `74.208.113.137` (the certificate request fails otherwise). The first deploy requests a Let's Encrypt certificate **without an email address** and accepts Let's Encrypt's terms, so agree to them before you run it.

```powershell
npm run deploy -- deploy --app people-pulse --dry-run   # fetch, CI result, build, smoke test; no server contact
npm run deploy -- deploy --app people-pulse             # the same, then send, deploy and verify
npm run deploy:tracker                                  # local page with the roadmap and the runs
```

The pipeline sends the image and the two release files, then runs on the server:

```bash
bash /opt/vps/app-deploy.sh /opt/vps/apps/people-pulse.conf up --from /opt/apps/people-pulse/releases/<commit12> --image people-pulse:<commit12>
```

On the first deploy, `up` generates `CIVIC_DEV_MASTER_KEY` and `CIVIC_BACKUP_KEY` in `/opt/apps/people-pulse/deploy/staging.env` (mode 600, never uploaded, never printed, never replaced once set). **Copy `CIVIC_BACKUP_KEY` to a password manager** from your own console: without it the encrypted backups cannot be restored (`docs/RUNBOOK.md`).

## What is on the server

```
/opt/vps/                   vps-setup.sh, app-deploy.sh, ports.reserved, apps/<app>.conf
/opt/apps/people-pulse/
  releases/<commit12>/      compose file, env example, REVISION (the current and previous release are kept)
  deploy/                   the installed compose file and env example, and staging.env (secrets)
  release.env               current and previous image and commit (no secrets)
```

## Check it works

`npm run deploy -- verify --app people-pulse`, or by hand:

```bash
curl -I https://teluguvoter.com/healthz        # 200
curl -I http://teluguvoter.com                 # 301 to https
curl -I https://www.teluguvoter.com            # 308 to https://teluguvoter.com
curl -I https://teluguvoter.com/metrics        # 404: the metrics page is not public
```

In a browser check the home page, the map, the language switch and the Media tab.

## Media preview on this site

The owner decided on 2026-12-08 that teluguvoter.com shows all loaded candidate news, video and live sources in preview mode, with a banner saying they have **not** given permission. `deploy/docker-compose.staging.yml` sets `CIVIC_PREVIEW_SOURCES: "1"`, and a heap limit (`NODE_OPTIONS: "--max-old-space-size=256"`) under the 384 MB container limit. Production never reads the preview setting. What it shows and keeps: [MEDIA_HUB.md](MEDIA_HUB.md).

After a deploy, from your computer (GET requests only):

```powershell
node scripts/media-smoke.mjs https://teluguvoter.com
```

It prints how much News, Watch and Live hold, the Telugu share, the stale sources and the time and size of each answer, and exits 1 when a list is empty or an answer fails. The feeds are first read shortly after the start, so wait a few minutes. Publishers may refuse this server's address; those show as stale. A channel in the Live list can still be refused by YouTube: check Live by hand on a phone.

### Switch the preview off

Switching it off hides the candidate sources and their items again. Sources an admin switched on with a real permission record are not touched.

- **For good:** set `CIVIC_PREVIEW_SOURCES: "0"` in `deploy/docker-compose.staging.yml` (and the expected value in `tests/civic/media.nopersist.test.ts`), get it onto `dev`, then `npm run deploy -- deploy --app people-pulse`.
- **At once (a complaint from a publisher):** in the IONOS console, change the same line to `"0"` in `/opt/apps/people-pulse/deploy/docker-compose.staging.yml`, then `cd /opt/vps && bash app-deploy.sh apps/people-pulse.conf up`. The next deploy installs the repository's file again, so also make the change above.

A line in `staging.env` has no effect: the value in the compose file wins.

## Updates, rollback and stop

Update: get the change onto `dev` and push it to GitHub, then `deploy` again (the pipeline builds `origin/dev`, see `BRANCH` in `deploy/vps/apps/people-pulse.conf`; `main` is not used by this site).

Rollback: `npm run deploy -- rollback --app people-pulse` starts the previous image with its compose file. It does **not** roll back the database. Migrations run at start and write a copy of the database first (`docs/DEPLOYMENT.md` section 7); if the newer release ran one, follow `docs/RUNBOOK.md`. Never edit an applied migration. Snapshot the VPS in the IONOS panel before any upgrade.

If a new release does not become healthy, `up` puts the current one back by itself, warns that migrations may have run, and fails.

In the IONOS console, as root:

```bash
cd /opt/vps
bash app-deploy.sh apps/people-pulse.conf check      # reports what is ready; changes nothing
bash app-deploy.sh apps/people-pulse.conf release    # which release runs
bash app-deploy.sh apps/people-pulse.conf up         # restarts the current release
bash app-deploy.sh apps/people-pulse.conf rollback
bash app-deploy.sh apps/people-pulse.conf down       # stops it; data and nginx site stay
```

## Safety on a shared server

`app-deploy.sh` only writes its own app's files: `/etc/nginx/sites-available/<APP_NAME>`, the compose project `<APP_NAME>` (its own containers and data volume), its own folder and settings file, and it removes only old releases and images of that app. It refuses to run if another nginx site or app settings file uses the same domain, if the port is taken, reserved for another app in `ports.reserved` or used by another settings file, if an nginx file of that name was not made by the script, if `nginx -t` fails before it starts, or if free memory is under `MIN_FREE_MB`. nginx is reloaded only after `nginx -t` passes, and the previous file is put back if it refuses. Only one deploy or rollback runs at a time.

Reserved ports: 3190 and 4195 (deals4americans.us, deployed from its own repository; until it is, this server refuses HTTPS requests for that domain) and 3200 (people-pulse). Never run `docker compose down -v` or `docker volume prune` on this server without reading what they list.

## Adding another app

1. Copy `apps/example.conf` to `apps/<name>.conf` and fill it in. The file name must equal `APP_NAME`.
2. Pick a free loopback port and record it in `ports.reserved`.
3. The app's compose file must publish only `127.0.0.1:<PORT>:<container port>`, take its image from `${APP_IMAGE}`, and need nothing from the repository besides itself and the env example.
4. Point the domain's A records at `74.208.113.137`, then `npm run deploy -- deploy --app <name>`.

`SOURCE=git` (the default when the line is missing) still works for an app the server should clone and update itself; it has no `rollback`.

## Not used: the pull timer

`deploy/vps/pull-and-deploy.sh` and `deploy/vps/systemd/` are **not used or installed** in this design, and do not fit an app with `SOURCE=upload`. Do not enable the timer. The GitHub workflow `release-image.yml` may still publish an image to the GitHub registry; this server does not pull it.

## Backups

All People Pulse state lives in the `people-pulse_pulse-data` Docker volume (database, media, audit anchors, backups). Run the backup and a restore drill as in `docs/RUNBOOK.md` and copy the encrypted backups off the server. The scripts for both, and the rebuild of a lost server, are in `docs/BACKUP_SQLITE.md`.

## Moving to production later

Do not turn this box into production by editing settings. Production needs the real adapters and data (`docs/DEPLOYMENT.md` sections 1 and 6, `docs/RELEASE_GATE.md`) and a hosting location counsel has cleared. Then use `NODE_ENV=production` with the root `docker-compose.yml` and a new settings file.

## Testing the server scripts

No server needed (Docker Desktop; apt downloads packages into a throw-away container):

```powershell
docker run --rm -v "${PWD}/deploy:/src:ro" ubuntu:24.04 bash /src/vps/test/container-test.sh
```

## Files

- `deploy/vps/vps-setup.sh`: prepares the server.
- `deploy/vps/app-deploy.sh`: deploys, rolls back and stops one app.
- `deploy/vps/server.conf`: which server the pipeline talks to.
- `deploy/vps/ports.reserved`: taken loopback ports.
- `deploy/vps/apps/people-pulse.conf`, `deploy/vps/apps/example.conf`: per-app settings.
- `deploy/vps/test/container-test.sh`: the test of the two scripts.
- `scripts/deploy.mjs` (`npm run deploy`): the local pipeline.
- `deploy/docker-compose.staging.yml`: People Pulse, published on `127.0.0.1:3200` only.
- `deploy/staging.env.example`: the settings the app reads.
