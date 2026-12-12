import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openBackup, readManifest } from "../civic/backup";
import { SqliteDb } from "./sqliteAdapter";
import type { Db } from "./types";

/**
 * Backups of the frozen SQLite audit file that were taken BEFORE an erasure still hold the erased person (S-253). The live log is the record of
 * which rows were erased: every row with `redacted > 0` there. A backup is "exposed" when the same seq is still unredacted (`redacted = 0`) in it.
 * This reads only; it deletes and changes nothing, and it never returns actor, object or metadata, only seq numbers and counts. What to do with an
 * exposed backup (expire it sooner, re-apply the erasure to a restored copy before use) is the retention decision of the owner and counsel.
 * The same `exposedRows` check works on a restored MySQL audit database, which is how a pre-erasure MySQL dump is checked.
 */
export async function redactedSeqs(live: Db): Promise<number[]> {
  return (await live.all<{ seq: number | string }>("SELECT seq FROM audit_log WHERE redacted > 0 ORDER BY seq")).map((r) => Number(r.seq));
}

/** Seq numbers in `copy` that the live log has erased but this copy still holds in clear. */
export async function exposedRows(copy: Db, erased: number[]): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < erased.length; i += 500) {
    const part = erased.slice(i, i + 500);
    const rows = await copy.all<{ seq: number | string }>(`SELECT seq FROM audit_log WHERE redacted = 0 AND seq IN (${part.map(() => "?").join(",")}) ORDER BY seq`, part);
    out.push(...rows.map((r) => Number(r.seq)));
  }
  return out;
}

export interface BackupExposure { manifest: string; createdAt: string; erasedRowsChecked: number; exposed: number; firstExposedSeq: number | null; error?: string }

/** Checks the audit file of every backup set (version 2 manifests) in `dir`, oldest first. `key` decrypts them. */
export async function scanFrozenBackups(o: { dir: string; key: Buffer; erased: number[] }): Promise<BackupExposure[]> {
  const out: BackupExposure[] = [];
  const manifests = fs.existsSync(o.dir) ? fs.readdirSync(o.dir).filter((f) => /\.manifest\.json$/.test(f)).sort() : [];
  for (const name of manifests) {
    const file = path.join(o.dir, name);
    const m = readManifest(file);
    if (!m) continue;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-scan-"));
    try {
      const { plain } = openBackup(path.join(o.dir, m.stores.audit.file), o.key);
      const copy = path.join(tmp, "audit.db");
      fs.writeFileSync(copy, plain, { mode: 0o600, flag: "wx" });
      const db = SqliteDb.open(copy, { readOnly: true });
      try {
        // only rows this backup already contains can be exposed
        const exposed = await exposedRows(db, o.erased);
        out.push({ manifest: name, createdAt: m.createdAt, erasedRowsChecked: o.erased.length, exposed: exposed.length, firstExposedSeq: exposed[0] ?? null });
      } finally { await db.close(); }
    } catch (e) {
      out.push({ manifest: name, createdAt: m.createdAt, erasedRowsChecked: o.erased.length, exposed: 0, firstExposedSeq: null, error: (e as Error).message.slice(0, 160) });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  return out;
}
