import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { decryptBuffer } from "../../server/civic/backup";
import {
  backupDatabases, binlogArgs, databaseName, dumpArgs, encryptToFile, restoreDatabase, restoreToPointInTime, rotateSets, ToolMissing, verifyFile,
  type Tool, type Tools,
} from "../../server/shared/mysqlBackup";

/**
 * MySQL backup and point-in-time restore logic (S-273) with STAND-IN tools (small node programs), so no server is involved. The real
 * mysqldump and mysql are exercised in tests/backend/mysqlBackup.repo.test.ts; mysqlbinlog has never been run (not installed here).
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mbk-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const key = crypto.randomBytes(32);
const dirFor = () => fs.mkdtempSync(path.join(root, "d-"));

const DUMP = "-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='binlog.000007', SOURCE_LOG_POS=1234;\nCREATE TABLE t (x INT);\n-- Dump completed on 2026-12-05\n";

interface Call { tool: Tool; args: string[] }
function standIns(o: { dump?: string; dumpExit?: number; binlog?: boolean; clientExit?: number } = {}): { tools: Tools; calls: Call[]; received: () => string[] } {
  const calls: Call[] = [];
  const sink = dirFor();
  let n = 0;
  const node = (code: string, args: string[] = []) => spawn(process.execPath, ["-e", code, "--", ...args]); // "--": the dump text starts with dashes
  const tools: Tools = {
    where: "stand-in",
    has: async (t) => t !== "mysqlbinlog" || !!o.binlog,
    spawn: (tool, args) => {
      calls.push({ tool, args });
      if (tool === "mysqldump") return node("process.stdout.write(process.argv[1], () => { process.stderr.write(process.argv[2] === '0' ? '' : 'no such database'); process.exitCode = Number(process.argv[2]); })", [o.dump ?? DUMP, String(o.dumpExit ?? 0)]);
      if (tool === "mysqlbinlog") return node("process.stdout.write('REPLAYED CHANGES\\n')");
      const out = path.join(sink, `client-${String(n++).padStart(2, "0")}`);
      return node("const fs=require('fs');const c=[];process.stdin.on('data',d=>c.push(d)).on('end',()=>{fs.writeFileSync(process.argv[1],Buffer.concat(c));process.exitCode=Number(process.argv[2])})", [out, String(o.clientExit ?? 0)]);
    },
  };
  return { tools, calls, received: () => fs.readdirSync(sink).sort().map((f) => fs.readFileSync(path.join(sink, f), "utf8")) };
}

describe("MySQL backup sets @E2E-336", { timeout: 60_000 }, () => {
  it("writes only ciphertext in the format of the other backups, with the binary log position in the manifest", async () => {
    const dir = dirFor(), s = standIns();
    const r = await backupDatabases({ tools: s.tools, databases: ["identity", "issues"], dir, key });
    expect(r.manifest.databases.map((d) => [d.name, d.binlog])).toEqual([["identity", { file: "binlog.000007", position: 1234 }], ["issues", { file: "binlog.000007", position: 1234 }]]);
    const blob = fs.readFileSync(path.join(dir, r.manifest.databases[0].file));
    expect(blob.includes("CREATE TABLE")).toBe(false);
    expect(decryptBuffer(blob, key).toString("utf8")).toBe(DUMP);
    expect(r.manifest.databases[0].plainBytes).toBe(Buffer.byteLength(DUMP));
    expect(fs.readdirSync(dir)).toHaveLength(3);
    expect(s.calls[0].args).toEqual(dumpArgs("identity", true));
    expect(s.calls[0].args).toContain("--single-transaction");
    await verifyFile(r.manifestFile, "issues", key);
  });

  it("leaves no files behind when the dump fails, ends early or records no position", async () => {
    for (const bad of [standIns({ dumpExit: 2 }), standIns({ dump: "CREATE TABLE half (" }), standIns({ dump: "-- Dump completed\n" })]) {
      const dir = dirFor();
      await expect(backupDatabases({ tools: bad.tools, databases: ["identity"], dir, key })).rejects.toThrow(/mysqldump of identity/);
      expect(fs.readdirSync(dir)).toEqual([]);
    }
    const dir = dirFor();
    const r = await backupDatabases({ tools: standIns({ dump: "-- Dump completed\n" }).tools, databases: ["identity"], dir, key, binlogPosition: false });
    expect(r.manifest.databases[0].binlog).toBeNull();
  });

  it("sends nothing to the server from a wrong key, a changed file or a changed manifest", async () => {
    const dir = dirFor(), s = standIns();
    const r = await backupDatabases({ tools: s.tools, databases: ["identity"], dir, key });
    const made: string[] = [];
    const base = { tools: s.tools, manifestFile: r.manifestFile, database: "identity", into: "copy", create: async (n: string) => void made.push(n) };
    await expect(restoreDatabase({ ...base, key: crypto.randomBytes(32) })).rejects.toThrow("backup authentication failed");
    const file = path.join(dir, r.manifest.databases[0].file);
    const blob = fs.readFileSync(file);
    blob[blob.length - 30] ^= 1;
    fs.writeFileSync(file, blob);
    await expect(restoreDatabase({ ...base, key })).rejects.toThrow("manifest sha256");
    // a manifest rewritten to match the damaged file: authentication still catches it
    const manifest = JSON.parse(fs.readFileSync(r.manifestFile, "utf8"));
    manifest.databases[0].sha256 = crypto.createHash("sha256").update(blob).digest("hex");
    fs.writeFileSync(r.manifestFile, JSON.stringify(manifest));
    await expect(restoreDatabase({ ...base, key })).rejects.toThrow("backup authentication failed");
    expect(made).toEqual([]);
    expect(s.calls.filter((c) => c.tool === "mysql")).toEqual([]);
  });

  it("restores the exact dump into a new database, and does not start when creating it fails", async () => {
    const dir = dirFor(), s = standIns();
    const r = await backupDatabases({ tools: s.tools, databases: ["identity"], dir, key });
    const base = { tools: s.tools, manifestFile: r.manifestFile, database: "identity", into: "copy", key };
    await restoreDatabase({ ...base, create: async () => undefined });
    expect(s.received()).toEqual([DUMP]);
    await expect(restoreDatabase({ ...base, create: async () => { throw new Error("database exists"); } })).rejects.toThrow("database exists");
    expect(s.received()).toHaveLength(1);
    const failing = standIns({ clientExit: 1 });
    await expect(restoreDatabase({ ...base, tools: failing.tools, create: async () => undefined })).rejects.toThrow("restore into copy failed");
  });

  it("encrypts an empty stream and refuses to overwrite a file", async () => {
    const file = path.join(dirFor(), "empty.enc");
    await encryptToFile(Readable.from([]), file, key);
    expect(decryptBuffer(fs.readFileSync(file), key)).toHaveLength(0);
    await expect(encryptToFile(Readable.from(["x"]), file, key)).rejects.toThrow(/EEXIST/);
  });

  it("rotates whole sets and refuses unsafe names", async () => {
    const dir = dirFor(), s = standIns();
    fs.writeFileSync(path.join(dir, "notes.txt"), "keep");
    for (let i = 1; i <= 3; i++) await backupDatabases({ tools: s.tools, databases: ["identity"], dir, key, keep: 2, now: new Date(Date.UTC(2026, 0, i)) });
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".manifest.json"))).toEqual(["mysql-20260102T000000000Z.manifest.json", "mysql-20260103T000000000Z.manifest.json"]);
    expect(fs.readdirSync(dir)).toHaveLength(5);
    expect(rotateSets(dir, 5)).toEqual([]);
    for (const bad of ["a b", "x;DROP", "../x", "`y`", ""]) expect(() => databaseName(bad)).toThrow(/unsafe/);
    await expect(backupDatabases({ tools: s.tools, databases: ["--all-databases"], dir, key })).rejects.toThrow(/unsafe/);
  });
});

describe("point-in-time restore @E2E-336", { timeout: 60_000 }, () => {
  const until = new Date("2027-01-01T10:15:30.900Z");

  it("replays that database's changes from the backup's position up to the chosen second", () => {
    expect(binlogArgs({ from: { file: "binlog.000002", position: 99 }, logs: ["binlog.000001", "binlog.000002", "binlog.000003"], database: "issues", into: "issues_back", until }))
      .toEqual(["--read-from-remote-server", "--start-position=99", "--stop-datetime=2027-01-01 10:15:30", "--rewrite-db=issues->issues_back", "--database=issues_back", "--skip-gtids", "binlog.000002", "binlog.000003"]);
    expect(() => binlogArgs({ from: { file: "binlog.000001", position: 4 }, logs: ["binlog.000002"], database: "a", into: "b", until })).toThrow(/no longer has/);
  });

  it("restores first, then pipes the binary log reader into the client", async () => {
    const dir = dirFor(), s = standIns({ binlog: true });
    const r = await backupDatabases({ tools: s.tools, databases: ["issues"], dir, key, now: new Date("2027-01-01T09:00:00Z") });
    await restoreToPointInTime({ tools: s.tools, manifestFile: r.manifestFile, database: "issues", into: "back", key, until, create: async () => undefined, binaryLogs: async () => ["binlog.000007", "binlog.000008"] });
    expect(s.calls.map((c) => c.tool)).toEqual(["mysqldump", "mysql", "mysqlbinlog", "mysql"]);
    expect(s.received()).toEqual([DUMP, "REPLAYED CHANGES\n"]);
  });

  it("says that mysqlbinlog is missing before creating anything, and rejects a moment before the backup", async () => {
    const dir = dirFor(), s = standIns();
    const r = await backupDatabases({ tools: s.tools, databases: ["issues"], dir, key, now: new Date("2027-01-01T09:00:00Z") });
    const made: string[] = [];
    const o = { manifestFile: r.manifestFile, database: "issues", into: "back", key, create: async (n: string) => void made.push(n), binaryLogs: async () => ["binlog.000007"] };
    await expect(restoreToPointInTime({ ...o, tools: s.tools, until })).rejects.toThrow(ToolMissing);
    await expect(restoreToPointInTime({ ...o, tools: standIns({ binlog: true }).tools, until: new Date("2026-12-31T00:00:00Z") })).rejects.toThrow(/before this backup/);
    expect(made).toEqual([]);
  });
});
