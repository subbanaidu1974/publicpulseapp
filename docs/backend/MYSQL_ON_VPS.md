# MySQL on the staging server

MySQL 8.4 in a container beside the staging app, for testing. It is not the launch database: that one moves to India before any real resident's data is collected ([DECISIONS.md](DECISIONS.md)).

## What this does and does not do

* **Moves to MySQL:** the audit log only (`PP_AUDIT_STORE=data`, [AUDIT_STORE.md](AUDIT_STORE.md)).
* **Stays on SQLite:** identity, issues and survey. The application has no switch for them yet. The cutover tool copies and verifies them into MySQL, but the app does not read that copy, and it goes stale at once.

Rehearse on a development machine first: `bash scripts/mysql-on-vps-rehearsal.sh` (needs Docker, openssl, curl, a free port 3200). It builds the image, signs up an account on SQLite, runs every step below, redeploys, checks that dropping the setting is refused, and restores a dump into a second server.

## Before the server

1. The server builds from the `dev` branch. The files and the image scripts used here (`cutover.cjs`, `mysql-users.cjs`) must be on `dev` and deployed.
2. Copy `deploy/docker-compose.mysql.staging.yml` and `deploy/mysql/` to the server's `deploy` folder. `npm run deploy` sends only the staging compose file, so copy these by hand.
3. Take a backup first (`docs/RUNBOOK.md`).

The server has 3.8 GB of memory. MySQL is capped at 768 MB (buffer pool 256 MB, performance schema off). No port is published.

## Steps, on the server, in the `deploy` folder

```sh
DC="docker compose -p people-pulse -f docker-compose.staging.yml -f docker-compose.mysql.staging.yml"
bash mysql/setup.sh                      # certificate and passwords, once, in mysql/secrets/
$DC up -d --wait mysql
$DC run --rm db-migrate
$DC run --rm db-users                    # after the migrations: the audit grants are on tables
$DC stop app                             # the sources must not change while they are copied
$DC run --rm cutover window on
$DC run --rm cutover prepare
$DC run --rm cutover plan                # must be clean
$DC run --rm cutover run --yes
$DC run --rm cutover verify
$DC run --rm cutover window off
DC="$DC" bash mysql/switch-audit.sh      # writes staging.env, starts the app
```

The settings are in `staging.env` and the certificate authority is in the app's volume, so an ordinary deploy keeps them. The MySQL container keeps running across deploys.

If the copy fails part way, the app is untouched: switch the window off, start the app, fix the cause, then empty the targets with `cutover wipe` ([CUTOVER.md](CUTOVER.md)).

## Going back

There is no switch back. Once the app has started with the MySQL audit log it refuses to start without it, so that the chain cannot fork. A rollback means restoring the SQLite audit file from a backup taken before the switch and losing the entries written since. `staging.env.before-mysql` is the file as it was.

## Backups

`npm run backup` inside the app image has no MySQL tools, so after the switch it exits 3 for the audit log. Use `bash mysql/dump.sh` for the MySQL databases, on a schedule, and keep the app's own backup for the SQLite files.

To restore, load the dump into an empty server initialised by `mysql/setup.sh` (it creates `pp_migrate`, which the triggers are defined by); the command is at the top of `mysql/dump.sh`.

The dump and `mysql/secrets/backup.key` are on the same server. Copy both elsewhere, or losing the server loses the data and its backups. Scheduling and off-server copies are not set up.

## Not covered

No point-in-time restore, no monitoring of the MySQL container, no certificate renewal (the certificate lasts 825 days), and no load test on the server.
