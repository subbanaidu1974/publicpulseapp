import { beforeAll, describe, expect, it } from "vitest";
import { auditAsync, migrate, resetDbForTests, verifyAuditChain, verifyAuditChainAsync } from "../../server/civic/core";
import { getStore } from "../../server/civic/core/stores";

// The log is checked page by page (loading it whole ran the live server out of memory). These rows cross several pages.
const ROWS = 4500;
beforeAll(async () => {
  resetDbForTests();
  await migrate();
  for (let i = 0; i < ROWS; i++) await auditAsync("system", "job.run", "job:test", { i });
}, 60_000);

describe("audit chain check across pages", () => {
  it("checks every row, both ways", async () => {
    expect(verifyAuditChain()).toEqual({ ok: true, checked: ROWS });
    expect(await verifyAuditChainAsync()).toEqual({ ok: true, checked: ROWS });
  });
  it("finds an edited row on a later page", async () => {
    const d = getStore("audit");
    const triggers = d.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'").all() as unknown as { name: string; sql: string }[];
    for (const t of triggers) d.exec(`DROP TRIGGER ${t.name}`);
    d.prepare("UPDATE audit_log SET meta = ? WHERE seq = 4200").run('{"i":0}');
    for (const t of triggers) d.exec(t.sql);
    for (const v of [verifyAuditChain(), await verifyAuditChainAsync()]) expect([v.ok, v.brokenAt, v.checked]).toEqual([false, 4200, 4199]);
  });
});
