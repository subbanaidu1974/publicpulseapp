import { beforeAll, describe, expect, it } from "vitest";
import { activeAuditDb, auditAsync, auditWriterActive, migrate, resetDbForTests, verifyAuditChain, verifyAuditChainAsync } from "../../server/civic/core";
import { getStore } from "../../server/civic/core/stores";

// The log is checked page by page (loading it whole ran the live server out of memory). These rows cross several pages.
const ROWS = 4500;
beforeAll(async () => {
  resetDbForTests();
  await migrate();
  for (let i = 0; i < ROWS; i++) await auditAsync("system", "job.run", "job:test", { i });
}, 240_000); // 4,500 separate writes: seconds on CI, minutes on MySQL in Docker on Windows

// In the MySQL application run the log has moved to the data layer, where only the async check reads it.
const both = async () => [...(auditWriterActive() ? [] : [verifyAuditChain()]), await verifyAuditChainAsync()];

/** Change one stored row behind the append-only triggers, then put the triggers back. */
async function editRow(seq: number, meta: string): Promise<void> {
  const db = activeAuditDb();
  if (db) {
    const triggers = await db.all<{ name: string; timing: string; event: string; body: string }>("SELECT trigger_name AS name, action_timing AS timing, event_manipulation AS event, action_statement AS body FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table = 'audit_log'");
    for (const t of triggers) await db.exec(`DROP TRIGGER \`${t.name}\``);
    await db.run("UPDATE audit_log SET meta = ? WHERE seq = ?", [meta, seq]);
    for (const t of triggers) await db.exec(`CREATE TRIGGER \`${t.name}\` ${t.timing} ${t.event} ON audit_log FOR EACH ROW ${t.body}`);
    return;
  }
  const d = getStore("audit");
  const triggers = d.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'").all() as unknown as { name: string; sql: string }[];
  for (const t of triggers) d.exec(`DROP TRIGGER ${t.name}`);
  d.prepare("UPDATE audit_log SET meta = ? WHERE seq = ?").run(meta, seq);
  for (const t of triggers) d.exec(t.sql);
}

describe("audit chain check across pages", () => {
  it("checks every row", async () => {
    for (const v of await both()) expect(v).toEqual({ ok: true, checked: ROWS });
  });
  it("finds an edited row on a later page", async () => {
    await editRow(4200, '{"i":0}');
    for (const v of await both()) expect([v.ok, v.brokenAt, v.checked]).toEqual([false, 4200, 4199]);
  });
});
