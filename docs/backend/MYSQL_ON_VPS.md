# MySQL on the staging server

MySQL 8.4 in a container beside the staging app, for testing. It is not the launch database: that one moves to India before any real resident's data is collected ([DECISIONS.md](DECISIONS.md)).

## What moves

| Store | Switch | Database |
| --- | --- | --- |
| Audit log | `PP_AUDIT_STORE=data` ([AUDIT_STORE.md](AUDIT_STORE.md)) | `pp_audit` |
| Identity | `PP_IDENTITY_STORE=data` | `pp_identity` |
| Issues | `PP_ISSUES_STORE=data` | `pp_issues` |
| Survey | `PP_SURVEY_STORE=data` | `pp_survey` |

Each switch is off by default. The content, history, shared and idempotency stores stay on SQLite.

The app refuses to start with a store switch when the database cannot be reached, its tables or columns differ from this release, the store is switched for the first time and the database is not an exact copy of the SQLite file, or a store that was switched before is no longer asked for (`server/civic/core/storeSwitch.ts`).

Rehearse on a development machine first: `bash scripts/mysql-on-vps-rehearsal.sh` (needs Docker, openssl, curl, a free port 3200). It builds the image, signs up an account on SQLite, runs every step below, redeploys, checks that dropping the setting is refused, and restores a dump into a second server.

## Releases after the switch

SQLite migrations still run on every start, but they do **not** reach a switched store.

* A release that adds a table or column makes the app refuse to start ("does not have this release's schema"). The MySQL schema is one baseline per store and has no upgrade step yet: the change has to be applied to the database by hand, or the data copied again into an empty one.
* A release whose migration only changes rows (for example new media source links) starts normally, and the change is **silently missing** on MySQL.

Check the release for new migrations before deploying it.

## Before the server

1. The server builds from the `dev` branch. This code, including the image scripts (`cutover.cjs`, `mysql-users.cjs`), must be on `dev` and deployed.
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
DC="$DC" bash mysql/switch.sh            # writes staging.env, starts the app
```

The settings are in `staging.env`; the certificate authority and the records of the switch are in the app's volume, so an ordinary deploy keeps them. The MySQL container keeps running across deploys.

If the copy fails part way, the app is untouched: switch the window off, start the app, fix the cause, then empty the targets with `cutover wipe` ([CUTOVER.md](CUTOVER.md)). If `switch.sh` fails because the app refuses to start, restore `staging.env.before-mysql` and start the app: nothing has been switched (no record is written until every store has passed its checks).

After the switch `cutover run` and `cutover wipe` refuse, because the databases hold the live data.

## Going back

There is no switch back. Once the app has started on MySQL it refuses to start without it, because the SQLite files are frozen from then on. A rollback means restoring the SQLite files from a backup taken before the switch and losing everything written since. `staging.env.before-mysql` is the settings file as it was.

## Backups

`npm run backup` inside the app image has no MySQL tools and does not dump the switched stores, so after the switch it exits 3. Use `bash mysql/dump.sh` for the MySQL databases, on a schedule, and keep the app's own backup for the files still on SQLite.

To restore, load the dump into an empty server initialised by `mysql/setup.sh` (it creates `pp_migrate`, which the triggers are defined by); the command is at the top of `mysql/dump.sh`.

The dump and `mysql/secrets/backup.key` are on the same server. Copy both elsewhere, or losing the server loses the data and its backups. Scheduling and off-server copies are not set up.

## Not covered

No point-in-time restore, no monitoring of the MySQL container, no certificate renewal (the certificate lasts 825 days), no load test on the server, and no review of concurrent writes beyond the existing tests (SQLite allowed one writer at a time; MySQL does not).
