import { describe, expect, it } from "vitest";
import { dbSql } from "../../scripts/db-grants";
import { auditGrants, storeAccounts, storeGrants } from "../../server/data/grants";
import { auditMigrations } from "../../server/data/schema/audit";

/** S-272 @E2E-312: the generated grants are checked against the schema, not only against themselves. */
describe("grants generated from the schema", () => {
  const a = storeAccounts("pp_");
  const sqlText = dbSql("pp_", "10.0.%").join("\n");

  it("the audit application user can only SELECT and INSERT audit_log: no UPDATE, DELETE or DDL", () => {
    const mine = auditGrants("pp_audit", a.audit).filter((g) => g.endsWith(`TO '${a.audit.app}'@'%'`) && g.includes(".audit_log "));
    expect(mine).toEqual([`GRANT SELECT, INSERT ON pp_audit.audit_log TO '${a.audit.app}'@'%'`]);
  });

  it("no audit user can DELETE or run DDL, and only the redactor can change audit_log rows (four columns)", () => {
    const g = auditGrants("pp_audit", a.audit);
    for (const s of g) expect(s).not.toMatch(/\b(DELETE|DROP|ALTER|CREATE|TRUNCATE|ALL)\b/);
    const updates = g.filter((s) => /UPDATE \(/.test(s) && s.includes(".audit_log "));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain(`'${a.audit.redactor}'`);
    expect(updates[0]).toMatch(/UPDATE \(actor, object, meta, redacted\)/);
  });

  it("every table named in an audit grant exists in the audit migration, and every audit table is covered", () => {
    const ddl = auditMigrations().map((m) => (typeof m.sql === "string" ? m.sql : m.sql.mysql ?? "")).join("\n");
    const tables = [...ddl.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]).sort();
    // `migrations` is the runner's own table, not part of the audit DDL; the application only reads it (S-256)
    const granted = [...new Set([...auditGrants("pp_audit", a.audit).join("\n").matchAll(/ON pp_audit\.(\w+) /g)].map((m) => m[1]))].filter((t) => t !== "migrations").sort();
    expect(granted).toEqual(tables);
  });

  it("runtime users never get DDL or server privileges, and every generated user requires TLS", () => {
    for (const s of storeGrants(a)) expect(s).not.toMatch(/\b(CREATE|DROP|ALTER|INDEX|REFERENCES|TRIGGER|GRANT OPTION|SUPER|FILE|PROCESS|SHUTDOWN)\b|\*\.\*/);
    for (const line of sqlText.split("\n").filter((l) => l.startsWith("CREATE USER"))) expect(line).toMatch(/REQUIRE SSL$/);
  });

  it("the generated script is stable text (reviewable in a diff)", () => {
    expect(dbSql("pp_", "10.0.%")).toEqual(dbSql("pp_", "10.0.%"));
    expect(sqlText).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON `pp\\_identity`.* TO 'pp_identity_app'@'10.0.%'");
  });
});
