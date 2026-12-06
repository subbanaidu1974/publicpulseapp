# Deploy the staging site to an IONOS VPS at teluguvoter.com

This puts People Pulse on one IONOS VPS with automatic HTTPS, as a **staging** site. It is not a production launch: `docs/DEPLOYMENT.md` section 1 explains that a real production start refuses to run until the real key, SMS, mail and number-check adapters and the real data pipeline exist. Read these limits before you start.

## What this site is, and is not

- It runs on **dev stand-ins and demo data** (`NODE_ENV=staging`, `CIVIC_ALLOW_DEMO=1`). Anyone can open it, but the numbers on it are demo numbers.
- **Sign-up codes are not delivered.** The SMS provider is a stand-in and `CIVIC_EXPOSE_DEV_OTP` must stay off on a public site (it would show codes to anyone). Real sign-up needs the real SMS adapter.
- **Do not put real resident data on it.** Keep it to demonstration.
- **Counsel items, not decided here:** where the VPS is located (the design wants India-region storage; a cross-border copy of backups needs counsel review, DPDP Act **[VERIFY]**), and the privacy wording for embedded YouTube videos.

## What you need

| Item | Notes |
|---|---|
| IONOS VPS | Ubuntu 22.04 or 24.04, 2 GB RAM or more, root or sudo SSH access. Note its public IPv4 address. |
| Domain | `teluguvoter.com` at atom.com. You must be able to edit its DNS records or change its nameservers. |
| SSH key | Log in with a key, not a password. |

## 1. Point the domain at the server (at atom.com)

Do this first: the certificate request in step 4 fails until the names resolve to the server.

1. In the domain's DNS settings add an **A record** for `@` (teluguvoter.com) with the VPS IPv4 address, and another **A record** for `www` with the same address. If the VPS has an IPv6 address, add matching `AAAA` records.
2. If atom.com does not let you edit DNS records, change the domain's **nameservers** to a DNS service that does (IONOS DNS, or Cloudflare with the proxy turned off) and add the records there.
3. Check from your computer (it can take from a few minutes up to a day): `nslookup teluguvoter.com` must show the VPS address.

## 2. Prepare the server (as root or with sudo)

```bash
# updates, a firewall that allows only SSH, HTTP and HTTPS, and Docker
apt-get update && apt-get -y upgrade
apt-get -y install ufw git ca-certificates curl
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw --force enable
curl -fsSL https://get.docker.com | sh
```

Also open ports 22, 80 and 443 in the IONOS Cloud Panel firewall policy for this server, if one is attached. Ports 80 and 443 must be reachable from the internet. Do not open port 3000: the app listens only on the internal compose network.

## 3. Get the code and write the secrets

```bash
git clone https://github.com/subbanaidu1974/publicpulseapp.git /opt/people-pulse
cd /opt/people-pulse/deploy
cp staging.env.example staging.env
# fill in the two keys with your own random values:
sed -i "s|^CIVIC_DEV_MASTER_KEY=.*|CIVIC_DEV_MASTER_KEY=$(openssl rand -hex 32)|" staging.env
sed -i "s|^CIVIC_BACKUP_KEY=.*|CIVIC_BACKUP_KEY=$(openssl rand -hex 32)|" staging.env
chmod 600 staging.env
```

**Copy `CIVIC_BACKUP_KEY` somewhere safe off the server** (a password manager). Without it the encrypted backups cannot be restored (`docs/RUNBOOK.md`). `staging.env` is ignored by git; never commit it.

## 4. Start it

```bash
cd /opt/people-pulse/deploy
docker compose -f docker-compose.staging.yml up -d --build
docker compose -f docker-compose.staging.yml ps          # app must become "healthy"
docker compose -f docker-compose.staging.yml logs -f caddy   # look for the certificate being obtained
```

The first build takes several minutes. Then open https://teluguvoter.com. `http://` redirects to `https://` and `www` redirects to the bare name.

## 5. Check it works

```bash
curl -I https://teluguvoter.com/healthz        # 200
curl -I https://teluguvoter.com/metrics        # 404: the metrics page is not public
curl -s https://teluguvoter.com/api/v1/degraded
```

In a browser check the home page, the map, the language switch and the Media tab.

## Updates and rollback

```bash
cd /opt/people-pulse && git pull
cd deploy && docker compose -f docker-compose.staging.yml up -d --build
```

Migrations run at start and write a copy of the database first (`docs/DEPLOYMENT.md` section 7). To roll back, `git checkout <earlier commit>` and run the same `up -d --build`. Never edit an applied migration.

## Backups

All state lives in the `pulse-data` Docker volume (database, media, audit anchors, backups). Run the backup and a restore drill as described in `docs/RUNBOOK.md`, and copy the encrypted backups off the server. Snapshot the VPS in the IONOS panel before any upgrade.

## Moving to production later

Do not turn this box into production by editing the settings. Production needs the real adapters and data (`docs/DEPLOYMENT.md` sections 1 and 6, `docs/RELEASE_GATE.md`), and a hosting location that counsel has cleared. Then switch to `NODE_ENV=production` using the root `docker-compose.yml`, and use the same Caddyfile.

## Files

- `deploy/docker-compose.staging.yml`: the app and Caddy.
- `deploy/Caddyfile`: HTTPS, the www redirect, the 4 MB request limit, `/metrics` blocked.
- `deploy/staging.env.example`: the settings to copy into `staging.env`.
