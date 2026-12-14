/**
 * Least-privilege MySQL grants (S-253, S-272). Statements are generated, never run by the application: an operator reads them and runs them
 * as an administrator. Every grant names one schema; no user is given anything in a second schema, which makes "no statement joins two
 * stores" a property of the database and not only of a test.
 */
import type { StoreSchema } from "./secrets";
import { ident } from "./types";

export interface AuditUsers { app: string; verifier: string; redactor: string }

const account = (user: string, host: string): string => {
  if (!/^[A-Za-z0-9_]{1,32}$/.test(user)) throw new Error(`unsafe MySQL user name "${user}" (letters, digits and _, at most 32)`);
  if (!/^[A-Za-z0-9_.%:-]{1,255}$/.test(host)) throw new Error(`unsafe MySQL host pattern "${host}"`);
  return `'${user}'@'${host}'`;
};

/**
 * The three users of the audit schema. The application can add rows and read them, never change or remove them. Redaction for erasure is a
 * separate user that can additionally change only the four columns `redactFor` writes. The verifier only reads. None can DELETE or alter.
 */
export function auditGrants(schema: string, users: AuditUsers, host = "%"): string[] {
  const s = ident(schema);
  if (new Set([users.app, users.verifier, users.redactor]).size !== 3) throw new Error("the audit app, verifier and redactor must be three different users");
  const a = account(users.app, host), v = account(users.verifier, host), r = account(users.redactor, host);
  return [
    `GRANT SELECT, INSERT ON ${s}.audit_log TO ${a}`,
    `GRANT SELECT, UPDATE ON ${s}.audit_head TO ${a}`,
    `GRANT SELECT ON ${s}.migrations TO ${a}`, // read at start: the app refuses a database that is behind the release (S-256)
    `GRANT SELECT, INSERT, UPDATE (status, attempts, last_error, acked_at) ON ${s}.audit_anchors TO ${a}`,
    `GRANT SELECT ON ${s}.audit_log TO ${v}`,
    `GRANT SELECT ON ${s}.audit_head TO ${v}`,
    `GRANT SELECT ON ${s}.audit_anchors TO ${v}`,
    `GRANT SELECT, INSERT, UPDATE (actor, object, meta, redacted) ON ${s}.audit_log TO ${r}`,
    `GRANT SELECT, UPDATE ON ${s}.audit_head TO ${r}`,
    `GRANT SELECT ON ${s}.audit_anchors TO ${r}`,
  ];
}

export interface StoreAccount { schema: string; user: string }
/** One account per store; the audit store has three users of its own (see auditGrants). */
export interface StoreAccounts { identity: StoreAccount; issues: StoreAccount; survey: StoreAccount; audit: { schema: string; app: string; verifier: string; redactor: string } }

/** The accounts as docs/backend/DATA_MODEL_MYSQL.md names them, for schemas `<prefix>identity`, `<prefix>issues` and so on. */
export function storeAccounts(prefix = "pp_"): StoreAccounts {
  const one = (s: Exclude<StoreSchema, "audit">): StoreAccount => ({ schema: prefix + s, user: `${prefix}${s}_app` });
  return { identity: one("identity"), issues: one("issues"), survey: one("survey"), audit: { schema: prefix + "audit", app: prefix + "audit_app", verifier: prefix + "audit_verify", redactor: prefix + "audit_redact" } };
}

/**
 * Data statements on one whole schema, nothing else: no DDL, no server privilege, no right to pass it on. In a database-level grant MySQL
 * reads `_` as "any character" (while the server's `partial_revokes` is OFF, the default), so it is escaped: without that, the grant for
 * `pp_identity` would also cover a schema called `ppXidentity`.
 */
export function appGrants(schema: string, user: string, host = "%"): string[] {
  return [`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${ident(schema).replace(/_/g, "\\_")}\`.* TO ${account(user, host)}`];
}

const ALL_STORES: readonly StoreSchema[] = ["identity", "issues", "survey", "audit"];

/**
 * Every grant of the four stores, or of those in `only` (a server that holds some of them: audit or identity on an instance of its own, where
 * a table grant on a missing schema would fail). Refuses a plan in which two stores share a schema or a user.
 */
export function storeGrants(a: StoreAccounts, host = "%", only: readonly StoreSchema[] = ALL_STORES): string[] {
  const schemas = [a.identity.schema, a.issues.schema, a.survey.schema, a.audit.schema];
  const users = [a.identity.user, a.issues.user, a.survey.user, a.audit.app, a.audit.verifier, a.audit.redactor];
  if (new Set(schemas).size !== schemas.length) throw new Error("every store needs a different schema");
  if (new Set(users).size !== users.length) throw new Error("every store needs a different user");
  return [
    ...(["identity", "issues", "survey"] as const).filter((s) => only.includes(s)).flatMap((s) => appGrants(a[s].schema, a[s].user, host)),
    ...(only.includes("audit") ? auditGrants(a.audit.schema, a.audit, host) : []),
  ];
}

export { account as mysqlAccount };
