# Database security: users, TLS, secrets and key rotation (S-272)

**State: built, tested and rehearsed against local MySQL 8.4 containers. No real server has run the rotation procedures, and no certificate for one exists. The pilot's secrets mechanism is mounted secret files, with no secrets-manager product (lead-decided, `docs/decisions/WAVE8_DECISIONS.md` D9).** The staging set-up that uses this is [MYSQL_ON_VPS.md](MYSQL_ON_VPS.md).

## Users and grants
`npx tsx scripts/db-grants.ts <host-pattern> [schema-prefix]` prints the SQL. Nothing is executed; a database administrator reads and runs it.

| User | Schema | May | May not |
|---|---|---|---|
| `pp_identity_app` | `pp_identity` | `SELECT, INSERT, UPDATE, DELETE` | anything in another schema; create, alter or drop |
| `pp_issues_app` | `pp_issues` | the same | the same |
| `pp_survey_app` | `pp_survey` | the same | the same |
| `pp_audit_app`, `pp_audit_verify`, `pp_audit_redact` | `pp_audit` | table by table, see `AUDIT_STORE.md` | delete or rewrite log rows |

- Every user is created with `REQUIRE SSL`.
- In a grant on a whole database MySQL reads `_` as a wildcard, so the generator escapes it. This is right while the server variable `partial_revokes` is `OFF` (the default). If a provider turns it on, the escaped names match nothing: remove the backslashes.
- **Schema changes** are not run by these users. Run migrations as a separate administrative user that exists only for the release step.
- The drift check (`MIGRATIONS.md`) needs a user that can see every object, including triggers.
- Not in the generator: the content schema for media metadata and any separate store a later story adds. Give each its own user.
- Separate instances for `pp_audit` and `pp_identity` are recommended in `DATA_MODEL_MYSQL.md`; they are optional and no server has them (see "Audit and identity on their own instances").

## TLS
`tlsOptions()` in `server/data/mysqlAdapter.ts`:
- a database on another machine: TLS cannot be switched off; the certificate chain and the host name are both checked. The host must be given as a name that is in the certificate, because mysql2 cannot check a certificate against a bare IP address;
- a database on this machine (`localhost`, `127.0.0.1`, `::1`): TLS is optional.
- `PP_DB_TLS_CA` names the PEM file of a private certificate authority. Without it the system authorities are used.

What was tried on the local container `pp-mysql` (MySQL 8.4.13, TLS 1.3):

| Attempt | Result |
|---|---|
| no CA configured | refused: the container's authority is self-made |
| the container's own CA, chain check | connects, encrypted |
| the container's own CA, chain and host name check | **fails**: the automatic server certificate names no host |
| no TLS | allowed by the container (`require_secure_transport` is off); refused for a user created with `REQUIRE SSL` |

The rehearsal (`npm run deploy:rehearse`, 2026-12-11) did connect with chain AND host-name verification to a MySQL 8.4 container whose certificate (made by the script, signed by a throwaway CA) names the host `mysql`, under the production rules. That is the first successful host-name check, but still not against a real provider's server: **host name verification has not been exercised against a real production server.** It must be tried against the production server before cutover. A server with only an automatic certificate (for example a MySQL container reached by another container) is not accepted from another machine: it needs a certificate that names the host. Set `require_secure_transport=ON` on the production server as well.

### Startup validation
`server/data/tlsPolicy.ts` (`dbTlsProblems`, `assertDbTls`) checks the settings before any connection is opened; it is called by `mysqlConfigFromEnv` and by the migration job (`scripts/db-migrate.ts`). With `NODE_ENV` or `CIVIC_ENV` set to `production`:
- every database connection uses TLS, **also one to this machine**: `tlsOptions` turns TLS on by default there and refuses `ssl: false`, and a loopback URL without `PP_DB_TLS_CA` is refused at startup;
- `PP_DB_TLS_CA` must be readable and contain a PEM certificate;
- always (any environment): a URL with `?ssl=false` (or `tls`, `sslmode` off), or a remote host given as an IP address, is refused. There is no switch that skips certificate checks.
The message names the variable and never a value. Tests: `tests/backend/tlsPolicy.test.ts`. The grants are also tested against the audit schema (`tests/backend/grantsFromSchema.test.ts`): the audit application user holds SELECT and INSERT on `audit_log` and nothing that changes or deletes a row; no runtime user holds DDL.

## Secrets
Database secrets are read in one place, `server/data/secrets.ts` (`readSecret`, `mysqlConfigFromEnv`): one URL per store (`PP_DB_<STORE>_URL`) and optionally its password apart (`PP_DB_<STORE>_PASSWORD`). Every such value can instead come from a file: `<NAME>_FILE` holds the path of a mounted secret, its last line break is ignored, and setting both `<NAME>` and `<NAME>_FILE` is refused (`tests/backend/secrets.test.ts`). Use it for passwords (`PP_DB_<STORE>_PASSWORD_FILE`, `PP_MIGRATE_<NAME>_PASSWORD_FILE`, `PP_SETUP_PASSWORD_FILE`, `MYSQL_BACKUP_URL_FILE`): the audit backup plan reads `PP_DB_AUDIT_URL` directly and does not know `PP_DB_AUDIT_URL_FILE`. The file must be readable by the container user. By default `mysql/switch.sh` writes the passwords into `staging.env`; files are opt-in (below). There is no shared fallback, so one store cannot be configured with another's user by omission. No secrets manager is integrated; if one is adopted later it goes behind `readSecret`. The application's other secrets (key provider, SMS, anchor signing) are still read where they are used.

### Password files on the staging set-up (opt-in)
`SECRET_FILES=1 bash mysql/switch.sh` writes each application password to `/var/lib/pulse/db-secrets/<NAME>` in the app's volume (owner `node`, mode 400) and puts `<NAME>_FILE` into `staging.env`. Run that way on an app that already switched, it moves the passwords out of `staging.env`. An ordinary deploy keeps the files. `rotate-password.sh` rotates a password kept there, and `finish` refuses to discard the old password while the file does not hold the new one; a `_FILE` pointing anywhere else is still left to the operator.

What it gives and what it does not:
- the passwords are no longer in the app container's environment or in `docker inspect`;
- they are still in `mysql/secrets/` on the host (`app.env`, `users.env`; the `db-users` job reads them there) and, once in a volume copy (`app-volume.sh save`), inside that encrypted file;
- only the database passwords move. `CIVIC_DEV_MASTER_KEY`, `CIVIC_BACKUP_KEY` and provider keys stay in `staging.env`;
- there is no central store, access log or automatic rotation;
- a volume restored from before a rotation, or from before the move to files, holds stale or no passwords: run `SECRET_FILES=1 bash mysql/switch.sh` again (with `APP_IMAGE` set);
- to go back: put the `PP_DB_..._PASSWORD=` lines of `mysql/secrets/app.env` into `staging.env`, remove the `_FILE` lines, restart the app.

Rehearsed locally on 2026-12-14 (`deploy/mysql/drills/secret-files.sh`): switch, move into files, rotation of every application user, a leak, an ordinary deploy, cutover back. Never run on a server.

## Rotation
| What | How | Interruption with one app container | Tried |
|---|---|---|---|
| Database password | `bash mysql/rotate-password.sh begin <who>`, check, `finish <who>` (`ALTER USER ... RETAIN CURRENT PASSWORD`, then `DISCARD OLD PASSWORD`; `mysql/secrets/` and `staging.env` are updated, so the `db-users` job keeps the new password) | about 1 to 4 s while the app restarts; with several servers restarted one by one, none | rehearsed locally with the app running |
| Database certificate authority | `bash mysql/rotate-ca.sh prepare`, `switch`, `finish` (both authorities trusted, new certificate loaded with `ALTER INSTANCE RELOAD TLS`, old one dropped) | about 1 to 3 s at each of the three steps | rehearsed locally with the app running; after it the first authority no longer verifies the server |
| Server certificate before it expires (825 days) | `bash mysql/server-cert.sh mysql/secrets/certs mysql`, then `ALTER INSTANCE RELOAD TLS` | none expected | the signing is rehearsed, this use of it is not |
| A leaked database password | `bash mysql/rotate-password.sh leaked <who>` (changed, old one discarded, that user's sessions ended, app restarted); keep the server log first | about 2 to 5 s; 10 to 17 s for the whole step | rehearsed locally |
| MySQL root password | change it in MySQL, in `mysql/secrets/root.env` and `jobs.env`, recreate the `mysql` container (its health check signs in with it) | the database restarts | not tried |
| Application keys (phone hash, encryption, pseudonyms) | the key versions and rehash procedure in `docs/PROVIDERS.md`; they protect the same data in SQLite and MySQL | none | tested on SQLite; the rehash statements also on MySQL |
| The audit key | do not rotate: it would break verification of the existing chain | - | - |

The rehearsal is `deploy/mysql/drills/rehearse.sh main` (2026-12-13 and 14, developer laptop, throwaway data). Rotate database passwords on a schedule the owner sets, and at once when a person with access leaves. No schedule is enforced by code.

## Audit and identity on their own instances
Optional. `deploy/mysql/drills/rehearse.sh separate` runs it locally: audit on one extra MySQL, identity on another, the other two stores on the first, and the identity and audit passwords from mounted files. What differs from one instance:
- each server needs its own certificate for its host name (`mysql/server-cert.sh <folder> <host>`), and its init SQL;
- the migration job runs per instance (`--only`, with `PP_MIGRATE_<NAME>_URL` pointing there), and so does `db-users`, with `PP_SETUP_URL` and `PP_SETUP_STORES=audit` (or `identity`, or `issues,survey`): a table grant for a schema that is not on the server fails;
- `cutover` takes the other hosts in `PP_DB_<STORE>_URL`; `mysql/switch.sh` writes one host for all four, so the settings are written by hand;
- **backups are per instance**: `DUMP_SERVICE` and `DUMP_DATABASES` of `mysql/dump.sh`, one folder each. A plain `dump.sh` would save the empty schemas of the first server and call it a backup;
- the deploy's automatic database upgrade and the daily backup timer assume one instance: change both before using this.

## Still open
The production server and its certificate (S-246 decides where it runs; nothing is provisioned); encryption at rest at the provider; a penetration test (separate, owner and counsel).
