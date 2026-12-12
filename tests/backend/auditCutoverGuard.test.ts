import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DevKeyProvider } from "../../server/civic/core";
import { SqliteDb, migrate } from "../../server/data";
import { AuditCutOverRefused, assertAuditNotCutOver, cutoverMarkerPath, probeAuditHead, readCutoverMarker, recordAuditCutover } from "../../server/data/auditCutoverGuard";
import { AuditStore } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";

/** S-253: a start with PP_AUDIT_STORE unset after the cutover is stopped. */
const dirs: string[] = [];
const env = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "audit-guard-")); dirs.push(d); return { PP_AUDIT_CUTOVER_MARKER: path.join(d, "sub", "audit-cutover.json") }; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe("audit cutover guard (S-253) @E2E-303", () => {
  it("lets an ordinary SQLite start through when no cutover happened", async () => {
    const e = env();
    await expect(assertAuditNotCutOver({ env: e, mode: "sqlite" })).resolves.toBeUndefined();
    expect(readCutoverMarker(e)).toBeNull();
  });

  it("stops a start with the switch unset once the marker exists, and names the file and the way back", async () => {
    const e = env();
    recordAuditCutover({ seq: 41, hash: "ab" }, e, () => new Date("2026-12-11T10:00:00Z"));
    const err = await assertAuditNotCutOver({ env: e, mode: "sqlite" }).catch((x) => x);
    expect(err).toBeInstanceOf(AuditCutOverRefused);
    expect(err.message).toContain("2026-12-11T10:00:00.000Z");
    expect(err.message).toContain(cutoverMarkerPath(e));
    expect(err.message).toMatch(/PP_AUDIT_STORE=data/);
  });

  it("never stops a start that asks for the data layer, and keeps the first marker", async () => {
    const e = env();
    const first = recordAuditCutover({ seq: 5, hash: "h5" }, e, () => new Date("2026-12-11T10:00:00Z"));
    const again = recordAuditCutover({ seq: 90, hash: "h90" }, e, () => new Date("2027-01-01T00:00:00Z"));
    expect(again).toEqual(first);
    await expect(assertAuditNotCutOver({ env: e, mode: "data" })).resolves.toBeUndefined();
  });

  it("treats an unreadable marker as present", async () => {
    const e = env();
    fs.mkdirSync(path.dirname(e.PP_AUDIT_CUTOVER_MARKER), { recursive: true });
    fs.writeFileSync(e.PP_AUDIT_CUTOVER_MARKER, "{not json");
    await expect(assertAuditNotCutOver({ env: e, mode: "sqlite" })).rejects.toBeInstanceOf(AuditCutOverRefused);
  });

  it("stops without a marker when the data-layer database is ahead of the frozen store, and not when it is level or empty", async () => {
    const e = env();
    const db = SqliteDb.open(":memory:");
    try {
      await migrate(db, auditMigrations());
      const store = new AuditStore(db, new DevKeyProvider("k"));
      const probe = () => probeAuditHead(db);
      await expect(assertAuditNotCutOver({ env: e, mode: "sqlite", probe, legacyHead: async () => ({ seq: 0, hash: "" }) })).resolves.toBeUndefined(); // empty target
      await store.append("p", "a.b", "o"); await store.append("p", "a.b", "o");
      await expect(assertAuditNotCutOver({ env: e, mode: "sqlite", probe, legacyHead: async () => ({ seq: 2, hash: "" }) })).resolves.toBeUndefined(); // level
      await expect(assertAuditNotCutOver({ env: e, mode: "sqlite", probe, legacyHead: async () => ({ seq: 1, hash: "" }) })).rejects.toThrow(/holds 2 entries and the SQLite audit store 1/);
    } finally { await db.close(); }
  });

  it("does not stop when the data-layer database cannot be read (the marker is the primary signal)", async () => {
    await expect(assertAuditNotCutOver({ env: env(), mode: "sqlite", probe: async () => { throw new Error("ECONNREFUSED"); } })).resolves.toBeUndefined();
  });
});
