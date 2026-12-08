# Deployment roadmap: teluguvoter.com on the reset VPS

Server `74.208.113.137` (reset, about 4 GB). The image is built on the owner's Windows machine from GitHub `main`, sent over SSH and only run on the server. Interfaces are in `deploy-roadmap/CONTRACT.md`; live status is in the tracker (`npm run deploy:tracker`, data in `deploy-roadmap/status.json`).

**Scope:** staging with demo data only (`DEPLOY_IONOS.md`). No real resident data. Sign-up codes are not delivered.

Owners: **owner** (you), **agent** (Claude), **pipeline** (`npm run deploy -- <command>`).

## 1. Server bootstrap

| Id | Task | Owner |
|----|------|-------|
| S1 | Generic setup script (`vps-setup.sh check, plan, apply`) and app deploy changes, tested in an `ubuntu:24.04` container | agent |
| S2 | Verify the reset server's new SSH host key in the IONOS console, then replace the old entry in `known_hosts`; confirm the `dfa_ionos` public key is authorized for root | owner |
| S3 | Confirm the IONOS panel firewall allows 22, 80 and 443; take a snapshot | owner |
| S4 | `server-check` and `server-plan`: Ubuntu 24.04+, x86_64, no SSH ForceCommand gate | pipeline |
| S5 | `server-apply`: packages, firewall (SSH allowed first), swap, log rotation, nginx default, `/opt/vps`, `/opt/apps` | pipeline |

## 2. Pipeline

| Id | Task | Owner |
|----|------|-------|
| P1 | Local pipeline `scripts/deploy.mjs` with tests | agent |
| P2 | Roadmap tracker page and local server | agent |
| P3 | Rehearsal `deploy --dry-run`: fetch `main`, build, smoke test (no server contact) | pipeline |
| P4 | Check GitHub CI for the commit (warns, does not block) | pipeline |

## 3. First deploy

| Id | Task | Owner |
|----|------|-------|
| F1 | Approve the first real deploy | owner |
| F2 | Send the image (`docker save` over SSH) and the release files | pipeline |
| F3 | `app-deploy.sh up`: generate secrets on the server (never printed), start on `127.0.0.1:3200` | pipeline |
| F4 | Copy `CIVIC_BACKUP_KEY` from the server's `staging.env` to a password manager, from your own console | owner |

## 4. HTTPS and domain

| Id | Task | Owner |
|----|------|-------|
| H1 | A records for `teluguvoter.com` and `www` point to the server | owner |
| H2 | Agree to the Let's Encrypt terms (the certificate is requested without an email address) | owner |
| H3 | nginx site and certificate (part of the first `up`); renewal reloads nginx | pipeline |

## 5. Verification

| Id | Task | Owner |
|----|------|-------|
| V1 | HTTPS health 200, HTTP and `www` redirect, `/metrics` 404 | pipeline |
| V2 | Browser check: home, map, language switch, Media tab | agent |
| V3 | Accept the staging site | owner |

## 6. Operations

| Id | Task | Owner |
|----|------|-------|
| O1 | Update: `deploy` again after a merge to `main` | pipeline |
| O2 | Rollback drill after the second release: `rollback`, then deploy again | pipeline |
| O3 | Backup and restore drill (`RUNBOOK.md`); copy encrypted backups off the server | owner |
| O4 | Monthly: reboot if Ubuntu asks for it, check disk and memory | owner |

Rollback restores the previous image and compose file, **not the database**. If the newer release ran a migration, follow `RUNBOOK.md`.

## 7. Adding another app

| Id | Task | Owner |
|----|------|-------|
| A1 | Copy `apps/example.conf` to `apps/<name>.conf`; pick a free port and record it in `ports.reserved` | agent |
| A2 | Point the new domain's A records at the server | owner |
| A3 | `deploy --app <name>` | pipeline |

Ports 3190 and 4195 stay reserved for deals4americans.us, which is deployed from its own repository. Until it is, HTTPS requests for that domain are refused by this server.

## Counsel items (flagged, not decided)

- Server location: the design wants India-region storage; cross-border copies of backups need review (DPDP Act **[VERIFY]**).
- Privacy wording for embedded YouTube videos.

Production is a separate effort (`DEPLOYMENT.md`, `RELEASE_GATE.md`), not a settings change on this box.
