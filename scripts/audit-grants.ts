/**
 * Prints the SQL that creates the three database users of the audit schema and grants them (S-253). Nothing is executed.
 *   npx tsx scripts/audit-grants.ts <schema> [host-pattern]      e.g. pp_audit 10.0.%
 * Run the output as a database administrator. RANDOM PASSWORD makes MySQL print each password once; put it straight into the secret store.
 */
import { auditGrants, mysqlAccount, type AuditUsers } from "../server/data";

export function auditSql(schema: string, host = "%"): string[] {
  const users: AuditUsers = { app: "pp_audit_app", verifier: "pp_audit_verify", redactor: "pp_audit_redact" };
  return [...Object.values(users).map((u) => `CREATE USER ${mysqlAccount(u, host)} IDENTIFIED BY RANDOM PASSWORD`), ...auditGrants(schema, users, host)];
}

if (/audit-grants\.ts$/.test(process.argv[1] ?? "")) {
  const [schema, host] = process.argv.slice(2);
  if (!schema) { console.log("usage: tsx scripts/audit-grants.ts <schema> [host-pattern]"); process.exit(2); }
  console.log(auditSql(schema, host).map((s) => s + ";").join("\n"));
}
