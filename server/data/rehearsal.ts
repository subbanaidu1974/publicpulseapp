import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLoopbackHost, MysqlDb, parseMysqlUrl } from "./index";
import { verifyTables } from "./copy";
import { CUTOVER_STORES, type CutoverStore, type StorePlan } from "./cutover";

/**
 * The rehearsal kit of the cutover (S-256). One command runs prepare, plan, window on, run, verify and back (rollback) on a COPY of a data
 * folder against four throw-away MySQL databases, and writes a report: row counts and a checksum per table, the time of every step, the length
 * of the read-only window, and an empty signature line. It never touches the folder it copies, never a database it did not create, and refuses a
 * MySQL server that is not on this machine. A report made from an invented data set is headed SYNTHETIC in its first heading and its file name
 * (decision L17); a report is never signed by this code.
 *
 * What it does not do: it does not make the rehearsal "real". A real rehearsal is a copy of the data of the server, made with the server stopped,
 * run with the owner present; the signature line stays empty until the data owner signs it.
 */
export interface StepLine { step: string; exit: number; ms: number; note?: string }
export interface TableCheck { store: CutoverStore; table: string; source_rows: number; target_rows: number; source_checksum: string; target_checksum: string; same: boolean }
export interface RehearsalResult {
  synthetic: boolean;
  source: string;
  at: string;
  steps: StepLine[];
  tables: TableCheck[];
  windowMs: number;
  totalRows: number;
  sqliteUntouched: boolean;
  ok: boolean;
}

export interface RehearsalOptions {
  /** A folder holding the data (civic.db, or identity.db, issues.db ...). Copied; the original is never written. Omit with `synthetic`. */
  from?: string;
  /** Invent the data: this many issue rows (and a tenth as many people and audit entries). The report is then headed SYNTHETIC. */
  synthetic?: number;
  /** A MySQL account on THIS machine that may create databases (never a production server). */
  mysqlUrl: string;
  /** Where the working copy is made (default: a new folder under the system temp directory). Removed at the end unless `keep`. */
  workDir?: string;
  keep?: boolean;
  /** Remove cached news rows with a link over 500 characters from the COPY before the plan (the same step as `cutover prune-news --yes`). Said in the report. */
  pruneNews?: boolean;
  /** The cutover command (scripts/cutover.ts main); passed in so this module does not import a script. */
  run: (argv: string[], env: NodeJS.ProcessEnv, log: (s: string) => void) => Promise<number>;
  /** Opens the source and target of every store from the environment (scripts/cutover.ts openStores). */
  open: (env: NodeJS.ProcessEnv) => { plans: StorePlan[]; close: () => Promise<void> };
  /** Fills a folder with invented data (scripts/cutover.ts knows the civic code that does it). */
  seed?: (dir: string, rows: number) => Promise<string>;
  log?: (s: string) => void;
}

const LOCAL_ONLY = "the rehearsal kit makes and drops databases: it only talks to a MySQL server on this machine (localhost, 127.0.0.1 or ::1)";

/** Hash of every file of a folder (names and contents), to prove the original was not written. */
export function folderHash(dir: string, onlyDbFiles = false): string {
  const h = crypto.createHash("sha256");
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { h.update("d:" + e.name); walk(f); } else if (!onlyDbFiles || /\.db$/.test(e.name)) { h.update("f:" + e.name); h.update(fs.readFileSync(f)); }
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** Where the stores of a copied folder are, as CIVIC_DB wants it. */
export function civicDbOf(dir: string): string {
  if (fs.existsSync(path.join(dir, "civic.db")) || CUTOVER_STORES.every((s) => fs.existsSync(path.join(dir, `civic.${s}.db`)))) return path.join(dir, "civic.db");
  if (CUTOVER_STORES.every((s) => fs.existsSync(path.join(dir, `${s}.db`)))) return dir + path.sep;
  throw new Error(`${dir} holds neither civic.db (with civic.identity.db ...) nor identity.db, issues.db, survey.db and audit.db: nothing to rehearse on`);
}

export async function rehearse(o: RehearsalOptions): Promise<RehearsalResult> {
  const log = o.log ?? (() => undefined);
  const u = parseMysqlUrl(o.mysqlUrl);
  if (!isLoopbackHost(u.host)) throw new Error(LOCAL_ONLY);
  if (!o.from === !o.synthetic) throw new Error("give either --from <data folder> (a copy is made) or --synthetic <rows> (invented data), not both and not neither");
  const work = o.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "pp-rehearsal-"));
  const dataDir = path.join(work, "data");
  const realData = path.resolve("data");
  if (path.resolve(work).startsWith(realData + path.sep) || path.resolve(work) === realData) throw new Error("the working copy must not be inside the real data/ folder");
  fs.mkdirSync(dataDir, { recursive: true });
  const synthetic = !!o.synthetic;
  let before: string | null = null;
  if (o.from) {
    const src = path.resolve(o.from);
    if (path.resolve(work).startsWith(src + path.sep)) throw new Error("the working folder must not be inside the folder it copies");
    before = folderHash(src);
    fs.cpSync(src, dataDir, { recursive: true });
  } else {
    if (!o.seed) throw new Error("no seeder given for --synthetic");
    await o.seed(dataDir, o.synthetic!);
  }

  const tag = crypto.randomBytes(3).toString("hex");
  const names = Object.fromEntries(CUTOVER_STORES.map((s) => [s, `rehearsal_${tag}_${s}`])) as Record<CutoverStore, string>;
  const admin = new MysqlDb({ host: u.host, port: u.port, user: u.user, password: u.password, database: "information_schema", poolSize: 1, waitMs: 0 });
  const touched = ["CIVIC_DB", "CIVIC_IDENTITY_DB", "CIVIC_ISSUES_DB", "CIVIC_SURVEY_DB", "CIVIC_AUDIT_DB", "PP_READ_ONLY", "PP_READ_ONLY_FILE", "PP_STORE_CUTOVER_MARKER", "PP_AUDIT_CUTOVER_MARKER",
    ...CUTOVER_STORES.flatMap((s) => [`PP_DB_${s.toUpperCase()}_URL`, `PP_DB_${s.toUpperCase()}_PASSWORD`, `PP_${s.toUpperCase()}_STORE`]), "PP_AUDIT_STORE", "PP_DB_TLS_CA"];
  const saved = Object.fromEntries(touched.map((k) => [k, process.env[k]]));
  for (const k of touched) delete process.env[k];
  const steps: StepLine[] = [];
  const lines: string[] = [];
  const sub = (s: string) => { lines.push(s); log("   " + s); };
  const tables: TableCheck[] = [];
  let windowMs = 0, ok: boolean, untouched: boolean, copyHash: string;
  try {
    for (const s of CUTOVER_STORES) {
      await admin.run(`CREATE DATABASE ${names[s]} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      const at = new URL(o.mysqlUrl); at.pathname = "/" + names[s];
      process.env[`PP_DB_${s.toUpperCase()}_URL`] = at.toString();
    }
    process.env.CIVIC_DB = civicDbOf(dataDir);
    process.env.PP_READ_ONLY_FILE = path.join(work, "read-only.flag");
    const step = async (name: string, argv: string[], note?: string): Promise<number> => {
      log(`[rehearsal] ${name}`);
      const t0 = Date.now();
      const exit = await o.run(argv, process.env, sub);
      steps.push({ step: name, exit, ms: Date.now() - t0, ...(note ? { note } : {}) });
      return exit;
    };
    let good = (await step("prepare", ["prepare"])) === 0;
    if (good && o.pruneNews) good = (await step("prune news", ["prune-news", "--yes"], "removed from the working COPY only: cached news rows with a link over 500 characters")) === 0;
    copyHash = folderHash(dataDir, true); // the database files themselves: the -wal and -shm files of an open WAL database change without a row changing
    good = good && (await step("plan", ["plan"])) === 0;
    let windowStart = 0;
    if (good) { good = (await step("window on", ["window", "on"])) === 0; windowStart = Date.now(); }
    good = good && (await step("run", ["run", "--yes"])) === 0;
    good = good && (await step("verify", ["verify"])) === 0;
    if (good) {
      // the table by table figures of the report: counts and checksums on both sides
      const opened = o.open(process.env);
      try {
        for (const p of opened.plans) {
          const names = (await p.source.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations' ORDER BY name")).map((r) => r.name);
          const v = await verifyTables(p.source, p.target, names);
          for (const t of v.tables) tables.push({ store: p.store, table: t.table, source_rows: t.from.rows, target_rows: t.to.rows, source_checksum: t.from.digest, target_checksum: t.to.digest, same: t.same });
        }
      } finally { await opened.close(); }
    }
    const back = await step("back (rollback before the switch: window off)", ["rollback"], "the application never moved, so there is nothing to restore; `cutover back` after a switch is rehearsed by tests/backend/rollback.test.ts");
    if (windowStart) windowMs = Date.now() - windowStart;
    untouched = folderHash(dataDir, true) === copyHash;
    ok = good && back === 0 && untouched && tables.length > 0 && tables.every((t) => t.same);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const s of CUTOVER_STORES) await admin.run(`DROP DATABASE IF EXISTS ${names[s]}`).catch(() => undefined);
    await admin.close().catch(() => undefined);
    if (!o.keep && !o.workDir) fs.rmSync(work, { recursive: true, force: true });
  }
  if (before !== null && folderHash(path.resolve(o.from!)) !== before) throw new Error("the folder that was copied changed during the rehearsal: this must never happen, do not use this report");
  return { synthetic, source: o.from ? path.resolve(o.from) : `invented, ${o.synthetic} issue rows`, at: new Date().toISOString(), steps, tables, windowMs, totalRows: tables.reduce((n, t) => n + t.source_rows, 0), sqliteUntouched: untouched, ok };
}

/** The report as Markdown. The first heading carries SYNTHETIC for an invented data set; the signature line is always empty. */
export function renderReport(r: RehearsalResult): string {
  const secs = (ms: number) => (ms / 1000).toFixed(2) + " s";
  const out: string[] = [];
  out.push(r.synthetic ? "# SYNTHETIC cutover rehearsal report (invented data, not a rehearsal on real data)" : "# Cutover rehearsal report (copy of a data folder)");
  out.push("");
  out.push(`- Made at: ${r.at}`);
  out.push(`- Data: ${r.source}`);
  out.push(`- Result: ${r.ok ? "every table the same on both sides, source files unchanged" : "NOT CLEAN: read the steps and tables below"}`);
  out.push(`- Rows copied: ${r.totalRows}`);
  out.push(`- Read-only window (window on to window off): ${secs(r.windowMs)}`);
  out.push(`- SQLite files unchanged by the run, verify and back: ${r.sqliteUntouched ? "yes" : "NO"}`);
  if (r.synthetic) out.push("- This says nothing about the time or the data of the real server. It does not replace the two rehearsals on a copy of real data.");
  out.push("", "## Steps", "", "| step | exit | time | note |", "| --- | ---: | ---: | --- |");
  for (const s of r.steps) out.push(`| ${s.step} | ${s.exit} | ${secs(s.ms)} | ${s.note ?? ""} |`);
  out.push("", "## Tables (row counts and checksums)", "", "| store | table | rows (source) | rows (target) | checksum (source) | checksum (target) | same |", "| --- | --- | ---: | ---: | --- | --- | --- |");
  for (const t of r.tables) out.push(`| ${t.store} | ${t.table} | ${t.source_rows} | ${t.target_rows} | ${t.source_checksum} | ${t.target_checksum} | ${t.same ? "yes" : "NO"} |`);
  out.push("", "## Signature", "", "Data owner (name): ", "", "Signature: ", "", "Date: ", "", "Left empty on purpose: only the data owner signs a rehearsal, and only a rehearsal on a copy of real data counts.", "");
  return out.join("\n");
}

/** File name of the report: it carries SYNTHETIC when the data was invented (decision L17). */
export const reportFileName = (r: Pick<RehearsalResult, "synthetic" | "at">): string => `CUTOVER-REHEARSAL-${r.synthetic ? "SYNTHETIC-" : ""}${r.at.replace(/[:.]/g, "-")}.md`;
