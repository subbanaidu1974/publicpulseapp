/**
 * Backup and restore drill for the MySQL audit store (S-253). It builds its own throw-away audit schema on SYNTHETIC entries, takes an encrypted
 * logical backup with the same tools as every other MySQL store (server/shared/mysqlBackup.ts), restores into a new database and then checks what
 * matters for a hash chain, not only row counts:
 *   - the restored head row equals the source head (seq and hash) and the restored log verifies end to end, including the acknowledged anchors;
 *   - audit_log, audit_anchors and audit_head have identical content digests (server/data/copy.ts);
 *   - a redacted row is still blank after the restore (an erasure is not undone by restoring a newer backup);
 *   - the next append on the restored database continues the chain (seq + 1, prev_hash = the old head) and the chain still verifies;
 *   - a backup file with one flipped byte is refused before anything reaches the server.
 * It drops what it created and touches nothing else. Durations describe the machine and size they were measured on, nothing else.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { MysqlDb, digestTable, migrate, verifyTables, type Db } from "./index";
import { AuditStore, type AuditKeys } from "./repos/audit";
import { auditMigrations } from "./schema/audit";
import { backupDatabases, databaseName, restoreDatabase, verifyFile, type CreateDatabase, type ServerLogin, type TableCheck, type Tools } from "../shared/mysqlBackup";

export const AUDIT_TABLES = ["audit_log", "audit_anchors", "audit_head"] as const;
const COLUMNS: Record<(typeof AUDIT_TABLES)[number], string[]> = {
  audit_log: ["seq", "ts", "actor", "action", "object", "meta", "actor_d", "object_d", "meta_d", "redacted", "prev_hash", "hash"],
  audit_anchors: ["seq", "hash", "ts", "status", "attempts", "last_error", "acked_at"],
  audit_head: ["id", "seq", "hash"],
};

export interface AuditDrillReport {
  ok: boolean; problems: string[]; entries: number; dumpBytes: number;
  head: { seq: number; hash: string };
  stepsMs: Record<string, number>;
  /** authenticate + restore + verify + compare */
  recoveryMs: number;
  checks: Record<string, boolean>;
}

const openServer = (login: ServerLogin, database: string): MysqlDb => new MysqlDb({ ...login, database, poolSize: 3 });
const tableChecks = async (db: Db): Promise<TableCheck[]> => { const out: TableCheck[] = []; for (const t of AUDIT_TABLES) out.push(await digestTable(db, t, COLUMNS[t])); return out; };

/** Flips one byte in the middle of a copy of `file` and returns the copy's path. */
function corruptedCopy(file: string): string {
  const copy = file + ".tampered";
  const b = fs.readFileSync(file);
  b[Math.floor(b.length / 2)] ^= 0xff;
  fs.writeFileSync(copy, b, { flag: "wx", mode: 0o600 });
  return copy;
}

export async function runAuditDrill(o: { login: ServerLogin; tools: Tools; dir: string; key: Buffer; keys: AuditKeys; prefix: string; entries?: number }): Promise<AuditDrillReport> {
  const entries = Math.max(10, o.entries ?? 2000);
  const id = crypto.randomBytes(4).toString("hex");
  const [source, restored] = ["src", "res"].map((k) => databaseName(`${o.prefix}auddrill_${k}_${id}`));
  const admin = openServer(o.login, "mysql");
  const made: string[] = [], open: Db[] = [];
  const create: CreateDatabase = async (name) => { await admin.run(`CREATE DATABASE \`${databaseName(name)}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); made.push(name); };
  const stepsMs: Record<string, number> = {};
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => { const t0 = Date.now(); try { return await fn(); } finally { stepsMs[name] = Date.now() - t0; } };
  const problems: string[] = [], checks: Record<string, boolean> = {};
  const expect = (name: string, ok: boolean, why: string) => { checks[name] = ok; if (!ok) problems.push(`${name}: ${why}`); };
  try {
    await create(source);
    const src = openServer(o.login, source); open.push(src);
    await migrate(src, auditMigrations(), { lockName: source });
    const store = new AuditStore(src, o.keys);
    let head = { seq: 0, hash: "" };
    await step("seed", async () => {
      for (let i = 0; i < entries; i++) head = await store.append(i % 7 === 0 ? "system" : `person:drill-${i % 40}`, i % 5 === 0 ? "drill.read" : "drill.write", `object:${i}`, { i, note: "synthetic తెలుగు '\"\\" });
      await store.redactFor("drill-3"); // an erased person: the restored copy must keep them erased
      { const h = await store.head(); if (h) head = { seq: h.seq, hash: h.hash }; }
      const at = Math.floor(entries / 2);
      const anchor = { seq: at, hash: (await store.hashAt(at))!, ts: new Date().toISOString() };
      await store.addPendingAnchor(anchor); await store.ackAnchor(anchor, new Date().toISOString());
    });
    const sourceCheck = await step("verify source", () => store.verify());
    expect("source verifies", sourceCheck.ok, sourceCheck.reason ?? "failed");
    const before = await tableChecks(src);
    const set = await step("backup", () => backupDatabases({ tools: o.tools, databases: [source], dir: o.dir, key: o.key, checks: async () => before }));
    const manifest = set.manifest.databases[0];

    const tampered = corruptedCopy(`${o.dir}/${manifest.file}`);
    const refused = await step("tamper check", async () => {
      // the manifest names the original file, so authenticate the corrupted copy under the original name in a sibling set
      const dir2 = `${o.dir}/tampered`; fs.mkdirSync(dir2, { recursive: true });
      fs.renameSync(tampered, `${dir2}/${manifest.file}`);
      fs.copyFileSync(set.manifestFile, `${dir2}/${set.manifestFile.split(/[\\/]/).pop()}`);
      try { await verifyFile(`${dir2}/${set.manifestFile.split(/[\\/]/).pop()}`, source, o.key); return false; } catch { return true; }
    });
    expect("a modified backup is refused", refused, "a backup with a flipped byte was accepted");

    await step("restore", () => restoreDatabase({ tools: o.tools, manifestFile: set.manifestFile, database: source, into: restored, key: o.key, create }));
    const res = openServer(o.login, restored); open.push(res);
    const live = new AuditStore(res, o.keys);
    const restoredHead = await res.get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_head WHERE id = 1");
    expect("head equals the source head", !!restoredHead && Number(restoredHead.seq) === head.seq && restoredHead.hash === head.hash, `source ${head.seq}, restored ${restoredHead?.seq}`);
    const verdict = await step("verify restored", () => live.verify());
    expect("restored chain verifies with its anchors", verdict.ok && verdict.checked === head.seq, verdict.reason ?? `checked ${verdict.checked} of ${head.seq}`);
    const same = await step("compare", () => verifyTables(src, res, [...AUDIT_TABLES]));
    expect("tables have identical content", same.tables.every((t) => t.same), same.tables.filter((t) => !t.same).map((t) => `${t.table} ${t.from.rows}/${t.to.rows}`).join(", "));
    const blank = await res.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM audit_log WHERE redacted = 1 AND actor <> '[redacted]'");
    expect("erased rows are still blank", Number(blank!.n) === 0, "a redacted row holds its text again");
    const next = await live.append("system", "drill.after_restore", "object:after");
    expect("the chain continues after the restore", next.seq === head.seq + 1 && (await res.get<{ prev_hash: string }>("SELECT prev_hash FROM audit_log WHERE seq = ?", [next.seq]))?.prev_hash === head.hash, "the next entry does not chain from the restored head");
    const again = await live.verify();
    expect("the extended chain verifies", again.ok, again.reason ?? "failed");
    return { ok: problems.length === 0, problems, entries, dumpBytes: manifest.plainBytes, head, stepsMs, recoveryMs: (stepsMs.restore ?? 0) + (stepsMs["verify restored"] ?? 0) + (stepsMs.compare ?? 0), checks };
  } finally {
    for (const d of open) await d.close().catch(() => undefined);
    for (const name of made) await admin.run(`DROP DATABASE IF EXISTS \`${name}\``).catch((e) => console.error(`audit drill: could not drop ${name}: ${(e as Error).message}`));
    await admin.close().catch(() => undefined);
  }
}
