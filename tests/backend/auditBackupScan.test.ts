import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DevKeyProvider } from "../../server/civic/core";
import { encryptBuffer } from "../../server/civic/backup";
import { SqliteDb, migrate } from "../../server/data";
import { exposedRows, redactedSeqs, scanFrozenBackups } from "../../server/data/auditBackupScan";
import { AuditStore } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";

/** S-253: which backups of the frozen audit file still hold a person the live log has erased. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-scan-test-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A frozen-file backup set with the audit store file `file`; the other stores are not needed by the scan. */
function writeSet(stamp: string, file: string, key: Buffer): void {
  const blob = encryptBuffer(fs.readFileSync(file), key);
  const name = `civic-${stamp}.audit.db.enc`;
  fs.writeFileSync(path.join(dir, name), blob);
  const entry = { file: name, bytes: blob.length, sha256: crypto.createHash("sha256").update(blob).digest("hex"), plainBytes: 0, tables: {} };
  fs.writeFileSync(path.join(dir, `civic-${stamp}.manifest.json`), JSON.stringify({ version: 2, createdAt: "2026-12-11T00:00:00Z", auditHead: null, stores: { audit: entry } }));
}

describe("backups that hold erased people (S-253) @E2E-303", () => {
  it("flags a backup taken before the erasure, passes one taken after, and reports only counts", async () => {
    const key = crypto.randomBytes(32);
    const live = SqliteDb.open(":memory:");
    try {
      await migrate(live, auditMigrations());
      const store = new AuditStore(live, new DevKeyProvider("k"));
      for (const who of ["person:a", "person:b", "person:a"]) await store.append(who, "x.y", "object:1");
      // the frozen file as it was before the erasure
      const before = path.join(dir, "before.db");
      await live.exec(`VACUUM INTO '${before.replace(/\\/g, "/")}'`);
      expect(await store.redactFor("a")).toBe(2);
      const after = path.join(dir, "after.db");
      await live.exec(`VACUUM INTO '${after.replace(/\\/g, "/")}'`);
      writeSet("20261211T000000000Z", before, key);
      writeSet("20261211T010000000Z", after, key);

      const erased = await redactedSeqs(live);
      expect(erased).toEqual([1, 3]);
      const rows = await scanFrozenBackups({ dir, key, erased });
      expect(rows.map((r) => [r.manifest, r.exposed, r.firstExposedSeq])).toEqual([["civic-20261211T000000000Z.manifest.json", 2, 1], ["civic-20261211T010000000Z.manifest.json", 0, null]]);
      expect(JSON.stringify(rows)).not.toMatch(/person:/);
      expect(await exposedRows(live, erased)).toEqual([]); // the live log itself is clean
      expect(await exposedRows(live, [])).toEqual([]);
    } finally { await live.close(); }
  });

  it("reports a backup it cannot read instead of passing it", async () => {
    const rows = await scanFrozenBackups({ dir, key: crypto.randomBytes(32), erased: [1] });
    expect(rows.every((r) => r.error)).toBe(true);
  });
});
