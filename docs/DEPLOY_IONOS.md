# Deploy to the shared IONOS VPS (teluguvoter.com, and any other app)

This server (IPv4 `74.208.113.137`) already serves deals4americans.us. Its nginx owns ports 80 and 443 and handles HTTPS with Let's Encrypt (certbot). Every app therefore runs as Docker Compose on a **loopback port** and nginx forwards its domain to it.

One script, `deploy/vps/app-deploy.sh`, deploys **any** such app from a small settings file in `deploy/vps/apps/`. People Pulse is `apps/people-pulse.conf`; `apps/example.conf` is the template for the next app.

## What People Pulse is here, and is not

- A **staging** site: **dev stand-ins and demo data** (`NODE_ENV=staging`, `CIVIC_ALLOW_DEMO=1`). `docs/DEPLOYMENT.md` section 1 explains why a real production start refuses to run until the real key, SMS, mail and number-check adapters and data pipeline exist.
- **Sign-up codes are not delivered** (the SMS provider is a stand-in; `CIVIC_EXPOSE_DEV_OTP` stays off on a public site).
- **No real resident data on it.**
- **Counsel items, not decided here:** the server's location (the design wants India-region storage; a cross-border copy of backups needs counsel review, DPDP Act **[VERIFY]**) and the privacy wording for embedded YouTube videos.

## Safety on a shared server

The script only ever writes its own app's files: `/etc/nginx/sites-available/<APP_NAME>`, the compose project `<APP_NAME>` (its own containers and data volume), its own folder and settings file. It refuses to run if another nginx site already uses the same domain, if the port is taken by something else, if an nginx file of that name was not made by the script, if `nginx -t` fails before it starts, or if free memory is under `MIN_FREE_MB`. nginx is reloaded only after `nginx -t` passes, and the previous file is put back if it refuses. After deploying it checks that the other sites listed in `OTHER_SITES` still answer.

Ports in use: 3190 and 4195 (deals4americans), 3200 (people-pulse). Never run `docker compose down -v` or `docker volume prune` on this server without reading what they list.

## Running it (first time)

Build and publish the image first (next section), then deploy. SSH to this server runs through a session gate (`/usr/local/sbin/ssh-session-gate`) that blocks remote commands, so run the script **in the IONOS Cloud Panel console** as root. Do not remove the gate.

Get the files onto the server once (Docker, nginx, certbot and git must already be installed; deals4americans needed them too):

```bash
git clone https://github.com/subbanaidu1974/publicpulseapp.git /opt/people-pulse
cd /opt/people-pulse/deploy/vps
bash app-deploy.sh apps/people-pulse.conf check     # reports what is ready; changes nothing
bash app-deploy.sh apps/people-pulse.conf plan      # shows what it would do; changes nothing
bash app-deploy.sh apps/people-pulse.conf up        # deploys
```

`up` generates `CIVIC_DEV_MASTER_KEY` and `CIVIC_BACKUP_KEY` in `/opt/people-pulse/deploy/staging.env` (mode 600, never printed, never replaced once set). **Copy `CIVIC_BACKUP_KEY` to a password manager**: without it the encrypted backups cannot be restored (`docs/RUNBOOK.md`).

DNS: `teluguvoter.com` and `www.teluguvoter.com` need A records for `74.208.113.137` at atom.com before `up` (the certificate request fails otherwise; `check` tells you if they do not resolve).

## Releasing: GitHub builds the image, the server only pulls

The server has too little memory to build on (about 220 MB free, and the build needs over 1 GB), so the image is built elsewhere and the server runs it. People Pulse needs about 90-130 MB to run. `apps/people-pulse.conf` therefore sets `BUILD=0` and `IMAGE=ghcr.io/subbanaidu1974/people-pulse:staging`.

**On GitHub, automatically.** `.github/workflows/release-image.yml` runs after CI passes on main (or by hand: Actions tab, "Release image", Run workflow). It builds the image for linux/amd64, starts it with a 384 MB limit, requires `/healthz`, the home page and an API route to answer and memory to stay under 300 MB, and only then publishes `:<commit>` and `:staging` to the GitHub container registry. It uses the workflow's own token (no personal token). It is free for a public repository. Set the repository variable `RELEASE_IMAGE` to `off` to switch it off.

**One-time, after the first publish:** the package is private by default. Either make it public (GitHub profile, Packages, `people-pulse`, Package settings, Change visibility; the image holds only the already-public demo app, no secrets) so the server pulls without a login, or keep it private and log in on the server with a classic token that has only `read:packages`.

**On the server, once, in the IONOS console as root:**

```bash
# only if the package is private:
docker login ghcr.io -u <your GitHub user>
cd /opt/people-pulse && git pull
cd deploy/vps
bash app-deploy.sh apps/people-pulse.conf up   # first deploy: pulls the image, nginx, certificate
```

**Automatic releases on the server (optional, nothing is installed until you do it):** a timer pulls the image every 5 minutes and runs `up` only when it changed, so a release reaches the server without anyone logging in over SSH. The session gate on SSH is not involved.

```bash
cp /opt/people-pulse/deploy/vps/systemd/pull-and-deploy@.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now pull-and-deploy@people-pulse.timer
journalctl -u pull-and-deploy@people-pulse.service -n 30     # what it did
```

Stop it with `systemctl disable --now pull-and-deploy@people-pulse.timer`. A failed deploy is left as it is; read the journal.

**Building on your own computer instead (optional):** `npm run release:image -- --no-push` fetches origin/main, builds in a clean copy and runs the same smoke test as a rehearsal. A real push from a computer needs a classic personal access token with `write:packages` (`docker login ghcr.io`), and the image name must match an account you can write to.

## Check it works

```bash
curl -I https://teluguvoter.com/healthz        # 200
curl -I https://teluguvoter.com/metrics        # 404: the metrics page is not public
curl -I https://www.teluguvoter.com            # 308 to https://teluguvoter.com
curl -I https://deals4americans.us             # unchanged
```

In a browser check the home page, the map, the language switch and the Media tab.

## Updates, stop and rollback

```bash
cd /opt/people-pulse/deploy/vps && bash app-deploy.sh apps/people-pulse.conf up    # pulls main, rebuilds, restarts
bash app-deploy.sh apps/people-pulse.conf down                                     # stops it; data and nginx site stay
```

Migrations run at start and write a copy of the database first (`docs/DEPLOYMENT.md` section 7). To roll back, `git -C /opt/people-pulse checkout <earlier commit>` and run `docker compose -p people-pulse -f deploy/docker-compose.staging.yml up -d --build` from `/opt/people-pulse` (the script's `up` pulls `main` again, so do not use it to stay on an old commit). Never edit an applied migration. Snapshot the VPS in the IONOS panel before any upgrade.

## Adding another app

1. Copy `apps/example.conf` to `apps/<name>.conf` and fill it in (a free loopback port, the repository, the compose file, the domain).
2. The app's compose file must publish only `127.0.0.1:<PORT>:<container port>`, never `0.0.0.0`.
3. Point the domain's A records at `74.208.113.137`, then `check`, `plan`, `up`.

## Backups

All People Pulse state lives in the `people-pulse_pulse-data` Docker volume (database, media, audit anchors, backups). Run the backup and a restore drill as in `docs/RUNBOOK.md` and copy the encrypted backups off the server.

## Moving to production later

Do not turn this box into production by editing settings. Production needs the real adapters and data (`docs/DEPLOYMENT.md` sections 1 and 6, `docs/RELEASE_GATE.md`) and a hosting location counsel has cleared. Then use `NODE_ENV=production` with the root `docker-compose.yml` and a new settings file.

## Files

- `deploy/vps/app-deploy.sh`: the generic deploy script.
- `deploy/vps/apps/people-pulse.conf`, `deploy/vps/apps/example.conf`: per-app settings.
- `deploy/vps/pull-and-deploy.sh` and `deploy/vps/systemd/`: the optional timer that pulls a new image.
- `.github/workflows/release-image.yml`: builds, smoke tests and publishes the image on GitHub. `scripts/release-image.mjs` (`npm run release:image`) does the same on a computer.
- `deploy/docker-compose.staging.yml`: People Pulse, published on `127.0.0.1:3200` only.
- `deploy/staging.env.example`: the settings the app reads.
