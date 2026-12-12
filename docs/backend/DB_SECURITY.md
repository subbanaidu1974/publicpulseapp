# Database security: users, TLS, secrets and key rotation (S-272)

**State: built and tested against a local MySQL 8.4 container. Nothing is deployed, and the running application still uses SQLite.**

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
- Separate instances for `pp_audit` and `pp_identity` are recommended in `DATA_MODEL_MYSQL.md`. The code treats them as separate connections, so this is configuration; it has not been set up.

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
Database secrets are environment variables read in one place, `server/data/secrets.ts` (`readSecret`, `mysqlConfigFromEnv`): one URL per store (`PP_DB_<STORE>_URL`) and optionally its password apart (`PP_DB_<STORE>_PASSWORD`). There is no shared fallback, so one store cannot be configured with another's user by omission. No secrets manager is integrated; a managed one is put behind `readSecret` when a provider is chosen (S-246). Until then the host's own protected environment holds them, and `.env` files are for development only. The application's other secrets (key provider, SMS, anchor signing) are still read where they are used.

## Rotation
| What | How | Interruption | Tried |
|---|---|---|---|
| Database password | `ALTER USER u IDENTIFIED BY '<new>' RETAIN CURRENT PASSWORD`; give every instance the new secret and restart them one by one; then `ALTER USER u DISCARD OLD PASSWORD` | none | on `pp-mysql` (`tests/backend/dbSecurity.test.ts`) |
| Database certificate authority | put the old and the new authority in the `PP_DB_TLS_CA` file, restart the instances, change the server certificate, later remove the old one | none expected | not tried |
| A leaked database password | change it without `RETAIN CURRENT PASSWORD`, end that user's sessions, then redeploy; read the audit log and the server log for the window | yes, for that store | not tried |
| Application keys (phone hash, encryption, pseudonyms) | the key versions and rehash procedure in `docs/PROVIDERS.md`; they protect the same data in SQLite and MySQL | none | tested on SQLite; the rehash statements also on MySQL |
| The audit key | do not rotate: it would break verification of the existing chain | - | - |

Rotate database passwords on a schedule the owner sets, and at once when a person with access leaves. No schedule is enforced by code.

## Still open
A secrets manager; the production server and its certificate; encryption at rest at the provider; separate instances; a penetration test (separate, owner and counsel).
