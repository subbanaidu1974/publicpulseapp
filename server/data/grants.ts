/**
 * Least-privilege MySQL grants (S-253, S-272). Statements are generated, never run by the application: an operator reads them and runs them
 * as an administrator. Every grant names one schema; no user is given anything in a second schema, which makes "no statement joins two
 * stores" a property of the database and not only of a test.
 */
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
    `GRANT SELECT, INSERT, UPDATE (status, attempts, last_error, acked_at) ON ${s}.audit_anchors TO ${a}`,
    `GRANT SELECT ON ${s}.audit_log TO ${v}`,
    `GRANT SELECT ON ${s}.audit_head TO ${v}`,
    `GRANT SELECT ON ${s}.audit_anchors TO ${v}`,
    `GRANT SELECT, INSERT, UPDATE (actor, object, meta, redacted) ON ${s}.audit_log TO ${r}`,
    `GRANT SELECT, UPDATE ON ${s}.audit_head TO ${r}`,
    `GRANT SELECT ON ${s}.audit_anchors TO ${r}`,
  ];
}

export { account as mysqlAccount };
