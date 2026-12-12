/**
 * Audit append throughput through the data layer (S-253). Appends are serialised on the chain head, so this is the ceiling of the whole log.
 *   npx tsx scripts/audit-throughput.ts [entries] [--writers 1,4,16] [--label "what this machine is"] [--json out.json]
 *                                                                      SQLite file in a temporary folder
 *   AUDIT_BENCH_URL=mysql://user:pass@host:port/ npx tsx ...           also MySQL, in a throw-away database that is dropped afterwards
 * AUDIT_BENCH_PREFIX names the throw-away database (default pp_bench_). A local measurement says nothing about production hardware: --label is
 * written into the JSON next to the machine description so a number is never read without it. The harness is for the real box too: run it there
 * with AUDIT_BENCH_URL pointing at the production-shaped database (a throw-away schema on it) and a label naming that hardware.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DevKeyProvider } from "../server/civic/core";
import { MysqlDb, SqliteDb, ident, migrate, parseMysqlUrl, type Db } from "../server/data";
import { AuditStore } from "../server/data/repos/audit";
import { auditMigrations } from "../server/data/schema/audit";

interface Line { target: string; writers: number; entries: number; seconds: number; perSecond: number; p50: number; p95: number; p99: number }
const lines: Line[] = [];
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function measure(label: string, db: Db, entries: number, writers: number): Promise<void> {
  const repo = new AuditStore(db, new DevKeyProvider("bench-key-not-a-secret"));
  const waits: number[] = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: writers }, async () => {
    while (next < entries) { const i = next++; const s = performance.now(); await repo.append("person:bench", "bench.append", "object:" + i, { i }); waits.push(performance.now() - s); }
  }));
  const secs = (performance.now() - t0) / 1000;
  waits.sort((a, b) => a - b);
  const at = (p: number) => waits[Math.min(waits.length - 1, Math.floor(p * waits.length))];
  const pct = (p: number) => at(p).toFixed(1);
  lines.push({ target: label, writers, entries, seconds: Number(secs.toFixed(2)), perSecond: Math.round(entries / secs), p50: Number(at(0.5).toFixed(1)), p95: Number(at(0.95).toFixed(1)), p99: Number(at(0.99).toFixed(1)) });
  console.log(`${label}, ${writers} writer(s): ${entries} appends in ${secs.toFixed(1)} s = ${Math.round(entries / secs)}/s; ms p50 ${pct(0.5)}, p95 ${pct(0.95)}, p99 ${pct(0.99)}`);
}

const entries = Math.max(1, Number(process.argv[2]?.startsWith("--") ? 2000 : process.argv[2] ?? 2000) || 2000);
const writerCounts = (arg("writers") ?? "1,16").split(",").map((n) => Math.max(1, Number(n) || 1));
console.log(`node ${process.version}, ${os.platform()} ${os.release()}, ${os.cpus()[0].model.trim()} x ${os.cpus().length}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-audit-bench-"));
try {
  for (const writers of writerCounts) {
    const db = SqliteDb.open(path.join(dir, `audit-${writers}.db`));
    try { await migrate(db, auditMigrations()); await measure("SQLite file (WAL)", db, entries, writers); } finally { await db.close(); }
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

let mysqlVersion: string | null = null;
const url = process.env.AUDIT_BENCH_URL;
if (url) {
  const c = parseMysqlUrl(url);
  const server = { host: c.host, port: c.port, user: c.user, password: c.password };
  const admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 1 });
  try {
    mysqlVersion = (await admin.get<{ v: string }>("SELECT VERSION() AS v"))!.v;
    console.log("MySQL " + mysqlVersion);
    for (const writers of writerCounts) {
      const name = ident((process.env.AUDIT_BENCH_PREFIX || "pp_bench_") + crypto.randomBytes(5).toString("hex"));
      await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      const db = new MysqlDb({ ...server, database: name, poolSize: 4 });
      try { await migrate(db, auditMigrations(), { lockName: name }); await measure("MySQL, pool 4", db, entries, writers); }
      finally { await db.close(); await admin.run(`DROP DATABASE ${name}`); }
    }
  } finally { await admin.close(); }
}

const jsonFile = arg("json");
if (jsonFile) {
  const cpus = os.cpus();
  fs.writeFileSync(jsonFile, JSON.stringify({ measuredAt: new Date().toISOString(), label: arg("label") ?? "unlabelled: say what machine this was", node: process.version, machine: `${os.platform()} ${os.release()}, ${cpus[0].model.trim()} x ${cpus.length}`, mysql: mysqlVersion, lines }, null, 2) + "\n");
  console.log(`wrote ${jsonFile}`);
}
