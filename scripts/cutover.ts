/**
 * The cutover tool (S-256): SQLite stores to MySQL. Read docs/backend/CUTOVER.md first. The SQLite files are only read, with one exception:
 * `prepare` adds the columns the legacy code creates lazily (ivr_call.dialect) to a file that does not have them yet.
 *
 *   npm run cutover -- prepare              create the tables in the four MySQL databases (migrations) and add those columns; safe to repeat
 *   npm run cutover -- plan [--no-digest]   dry run: counts, digests and every reason the run would be refused. Exit 1 when refused.
 *   npm run cutover -- window on|off|status the read-only window (writes answer 503). `off` is also the rollback.
 *   npm run cutover -- run --yes            copy, verify and finish all four stores. Refuses unless the window is on and the plan is clean.
 *   npm run cutover -- verify               compare counts and digests again
 *   npm run cutover -- rollback             window off, BEFORE the switch: the SQLite stores were only read, the application never moved
 *   npm run cutover -- back --stores identity,issues --yes   AFTER the switch: new SQLite files from the MySQL rows, the switch records removed.
 *                                           Stop the application and switch the window on first (docs/backend/MYSQL_ON_VPS.md, "Going back").
 *   npm run cutover -- wipe --confirm a,b,c,d   empty the four MySQL databases (rehearsals only); names must match the real databases
 *   npm run cutover -- rehearse (--from <data folder> | --synthetic <rows>) [--mysql-url <url>] [--out <folder>] [--keep]
 *                                           the rehearsal kit: prepare, plan, window, run, verify and back on a COPY of the folder (or on invented data)
 *                                           against four throw-away databases on THIS machine, then a report with counts, checksums, timings and an
 *                                           empty signature line (headed SYNTHETIC for invented data). The folder itself is never written.
 * Add --report <file> to write the JSON report. Exit codes: 0 done, 1 refused or verification failed, 2 usage or configuration.
 *
 * Sources: the files of CIVIC_IDENTITY_DB / CIVIC_ISSUES_DB / CIVIC_SURVEY_DB / CIVIC_AUDIT_DB (or derived from CIVIC_DB).
 * Targets: PP_DB_IDENTITY_URL / PP_DB_ISSUES_URL / PP_DB_SURVEY_URL / PP_DB_AUDIT_URL (+ _PASSWORD, PP_DB_TLS_CA) as server/data/secrets.ts reads them.
 * The user in those URLs needs CREATE/DROP TRIGGER on its database for `run` (the load takes the insert triggers off and puts them back).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKeys } from "../server/civic/core";
import { registeredMigrations, storeFile } from "../server/civic/core/stores";
import { readStoreMarker, requestedStores, storeMarkerPath } from "../server/civic/core/storeSwitch";
import { cutoverMarkerPath, readCutoverMarker } from "../server/data/auditCutoverGuard";
import { MysqlDb, SqliteDb, checksumOf, migrate, mysqlConfigFromEnv, type Db } from "../server/data";
import { buildSqliteCopy, installSqliteCopy, RollbackRefused, type BackPlan } from "../server/data/rollback";
import { expectedMigrations } from "../server/data/schema/upgrades";
import { AuditStore } from "../server/data/repos/audit";
import { CUTOVER_STORES, CutoverRefused, NEWS_LINK_MAX, addLazyColumns, copyStore, planStore, pruneOverlongNews, verifyStore, wipeTarget, type CopyReport, type CutoverStore, type StorePlan, type StoreReport } from "../server/data/cutover";
import { auditMigrations } from "../server/data/schema/audit";
import { identityMysqlMigrations } from "../server/data/schema/identity";
import { issuesMysqlMigrations } from "../server/data/schema/issues";
import { surveyMysqlMigrations } from "../server/data/schema/survey";
import { rehearse, renderReport, reportFileName } from "../server/data/rehearsal";
import { enterWindow, leaveWindow, readOnlyFile, windowActive } from "../server/data/readOnlyWindow";

const MIGRATIONS = { identity: identityMysqlMigrations, issues: issuesMysqlMigrations, survey: surveyMysqlMigrations, audit: auditMigrations };

/** The audit store's last step: the head of the copied chain. The chain must verify, and the head never goes backwards. */
export const finishStore = async (p: StorePlan): Promise<string | undefined> => {
  if (p.store !== "audit") return undefined;
  // the chain check needs the application's own key provider (core getKeys(): the same key material the server runs with); a wrong key refuses the run
  const head = await new AuditStore(p.target, getKeys()).adoptHead();
  return `audit head set to seq ${head.seq}`;
};

export interface Opened { plans: StorePlan[]; close: () => Promise<void> }
export function openStores(env: NodeJS.ProcessEnv = process.env, only?: CutoverStore[]): Opened {
  const open: Db[] = [], plans: StorePlan[] = [];
  const cleanup = async () => { for (const d of open) await d.close().catch(() => undefined); };
  for (const store of only ?? CUTOVER_STORES) {
    const file = storeFile(store);
    if (file === ":memory:" || !fs.existsSync(file)) throw new Error(`the ${store} source is ${file === ":memory:" ? "in memory" : file + " (not found)"}: set CIVIC_${store.toUpperCase()}_DB or CIVIC_DB`);
    const cfg = mysqlConfigFromEnv(store, env);
    if (!cfg) throw new Error(`PP_DB_${store.toUpperCase()}_URL is not set`);
    const source = SqliteDb.open(file, { readOnly: true });
    const target = new MysqlDb({ ...cfg, poolSize: 4 });
    open.push(source, target);
    plans.push({ store, source, target });
  }
  return { plans, close: cleanup };
}

/**
 * Invented data for a rehearsal (nothing here is a real person or report): `rows` issues, a tenth as many people and audit entries (at most
 * 5000, the chain is hashed one entry at a time), through the real stores so the files have this release's schema. Returns the CIVIC_DB value.
 */
export async function seedSynthetic(dir: string, rows: number): Promise<string> {
  const saved = process.env.CIVIC_DB;
  const file = path.join(dir, "civic.db");
  process.env.CIVIC_DB = file;
  try {
    await import("../server/civic/index"); await import("../server/people-api"); await import("../server/photo-submissions");
    const core = await import("../server/civic/core");
    const { getStore, closeStores } = await import("../server/civic/core/stores");
    closeStores(); core.migrate();
    const t = new Date().toISOString();
    const many = (db: ReturnType<typeof getStore>, sql: string, n: number, args: (i: number) => (string | number)[]): void => {
      const st = db.prepare(sql);
      db.exec("BEGIN");
      try { for (let i = 0; i < n; i++) st.run(...args(i)); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
    };
    many(getStore("identity"), "INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", Math.max(1, Math.floor(rows / 10)), (i) => ["synthetic-person-" + i, t, t]);
    many(getStore("issues"), "INSERT INTO issue (id, category, village_lgd, department, status, reporter_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", rows,
      (i) => ["synthetic-issue-" + i, ["water", "road", "power", "health"][i % 4], "SYNTHETIC-V" + (i % 500), "SYNTHETIC-DEPT", "open", "synthetic-pseudonym-" + i, t, t]);
    for (let i = 0; i < Math.min(5000, Math.max(25, Math.floor(rows / 10))); i++) core.audit("system", "rehearsal.synthetic", "obj-" + i, { n: i });
    closeStores();
  } finally { if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved; }
  return file;
}

/** The way back after the switch: every store asked for is built and compared first, then the files and the switch records change. */
async function goBack(stores: CutoverStore[], env: NodeJS.ProcessEnv, log: (s: string) => void): Promise<void> {
  // every module that registers a SQLite migration, so the new files have this release's schema
  await import("../server/civic/index");
  await import("../server/people-api");
  await import("../server/photo-submissions");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const open: Db[] = [], built: { store: CutoverStore; file: string; temp: string }[] = [];
  try {
    for (const store of stores) {
      const cfg = mysqlConfigFromEnv(store, env);
      if (!cfg) throw new Error(`PP_DB_${store.toUpperCase()}_URL is not set`);
      const source = new MysqlDb({ ...cfg, poolSize: 4 });
      open.push(source);
      const expected: BackPlan["expected"] = store === "audit"
        ? auditMigrations().flatMap((m) => (typeof m.sql !== "string" && m.sql.mysql ? [{ id: m.id, checksum: checksumOf(m.sql.mysql) }] : []))
        : expectedMigrations(store);
      const file = storeFile(store);
      const r = await buildSqliteCopy({ store, file, source, expected, sqlite: registeredMigrations().filter((m) => m.store === store), ...(store === "audit" ? { keys: getKeys() } : {}) }, stamp);
      built.push({ store, file, temp: r.temp });
      log(`[${store}] built and compared: ${r.rows} rows in ${r.tables} tables`);
    }
    for (const b of built) log(`[${b.store}] ${b.file} replaced; the file frozen at the switch is kept as ${installSqliteCopy(b.file, b.temp, stamp)}`);
  } finally {
    for (const b of built) fs.rmSync(b.temp, { force: true }); // nothing left to remove once installed
    for (const d of open) await d.close().catch(() => undefined);
  }
  // the records of the switch go last: until then the application still insists on MySQL, and this command can be run again
  const civic = stores.filter((s) => s !== "audit");
  if (civic.length) {
    const file = storeMarkerPath(env), marker = readStoreMarker(env);
    fs.copyFileSync(file, `${file}.before-rollback-${stamp}`);
    for (const s of civic) delete marker[s as keyof typeof marker];
    fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
  }
  if (stores.includes("audit")) fs.renameSync(cutoverMarkerPath(env), `${cutoverMarkerPath(env)}.before-rollback-${stamp}`);
  log(`done. Before starting the application remove from its settings: ${stores.map((s) => `PP_${s.toUpperCase()}_STORE`).join(", ")}. Then switch the window off.`);
}

const showPlan = (r: StoreReport, log: (s: string) => void): void => {
  log(`[${r.store}] ${r.tables.length} source tables, ${r.tables.filter((t) => t.copy).length} to copy, ${r.tables.reduce((n, t) => n + t.source_rows, 0)} rows`);
  for (const t of r.tables) log(`   ${t.copy ? "copy" : "skip"} ${t.table.padEnd(34)} source ${String(t.source_rows).padStart(8)} rows${t.source_digest ? " digest " + t.source_digest.slice(0, 12) : ""}   target ${t.target_rows === null ? "-" : t.target_rows}${t.note ? "  (" + t.note + ")" : ""}`);
  for (const w of r.warnings) log("   warning: " + w);
  for (const x of r.refusals) log("   REFUSED: " + x);
};

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log): Promise<number> {
  const [cmd, ...rest] = argv;
  const flag = (n: string) => rest.includes(n);
  const value = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const report: Record<string, unknown> = { command: cmd, at: new Date().toISOString() };
  const save = () => { const f = value("--report"); if (f) fs.writeFileSync(f, JSON.stringify(report, null, 2) + "\n"); };
  try {
    if (cmd === "window") {
      const sub = rest[0];
      if (sub === "on") log("read-only window on: " + enterWindow(env));
      else if (sub === "off") log(leaveWindow(env) ? "read-only window off" : "the window was not on");
      else if (sub === "status") log(windowActive(env) ? `read-only window is ON (${readOnlyFile(env)})` : "read-only window is off");
      else { log("usage: window on|off|status"); return 2; }
      return 0;
    }
    if (cmd === "rollback") {
      log(leaveWindow(env) ? "read-only window off." : "the window was not on.");
      log("The SQLite stores were only read; the application still runs on them. Nothing to restore. Empty the MySQL targets with `wipe` before another attempt.");
      return 0;
    }
    if (cmd === "back") {
      const stores = (value("--stores") ?? "").split(",").map((s) => s.trim()).filter(Boolean) as CutoverStore[];
      if (!stores.length || stores.some((s) => !CUTOVER_STORES.includes(s))) { log(`usage: back --stores <some of ${CUTOVER_STORES.join(",")}> --yes`); return 2; }
      const marker = readStoreMarker(env);
      const never = stores.filter((s) => (s === "audit" ? !readCutoverMarker(env) : !marker[s]));
      if (never.length) { log(`back: refused, there is no record that ${never.join(", ")} was switched; its SQLite file is the live one and is not replaced`); return 1; }
      if (!windowActive(env)) { log("back: refused, the read-only window is not on. Stop the application, then npm run cutover -- window on"); return 1; }
      if (!flag("--yes")) { log("back: add --yes to replace the SQLite files"); return 2; }
      await goBack([...new Set(stores)], env, log);
      return 0;
    }
    if (cmd === "rehearse") {
      const url = value("--mysql-url") ?? env.MYSQL_REHEARSAL_URL ?? env.MYSQL_TEST_URL;
      const from = value("--from"), synth = value("--synthetic") === undefined ? undefined : Number(value("--synthetic"));
      if (!url || (synth !== undefined && !(synth > 0))) { log("usage: rehearse (--from <data folder> | --synthetic <rows>) --mysql-url <mysql://user:pass@127.0.0.1:port> [--out <folder>] [--keep] [--prune-news]"); return 2; }
      const r = await rehearse({ mysqlUrl: url, from, synthetic: synth, keep: flag("--keep"), pruneNews: flag("--prune-news"), run: main, open: (e) => openStores(e), seed: seedSynthetic, log });
      const out = path.resolve(value("--out") ?? os.tmpdir());
      fs.mkdirSync(out, { recursive: true });
      const file = path.join(out, reportFileName(r));
      fs.writeFileSync(file, renderReport(r));
      fs.writeFileSync(file.replace(/\.md$/, ".json"), JSON.stringify(r, null, 2) + "\n");
      log(`rehearsal ${r.ok ? "clean" : "NOT CLEAN"}: ${r.totalRows} rows, window ${(r.windowMs / 1000).toFixed(2)} s, report ${file}`);
      return r.ok ? 0 : 1;
    }
    if (!cmd || !["prepare", "plan", "run", "verify", "wipe", "prune-news"].includes(cmd)) { log("usage: tsx scripts/cutover.ts prepare|plan|run|verify|window|rollback|back|wipe|prune-news|rehearse (see the header of this file)"); return 2; }
    const { plans, close } = openStores(env);
    try {
      if (cmd === "prepare") {
        for (const p of plans) {
          const r = await migrate(p.target, MIGRATIONS[p.store](), { lockName: `pp_cutover_${p.store}` });
          log(`[${p.store}] migrations applied: ${r.applied.length ? r.applied.join(", ") : "none (already up to date)"}`);
          const writable = SqliteDb.open(storeFile(p.store)); // the only writable handle on a source, for this one step
          try { for (const c of await addLazyColumns(p.store, writable)) log(`[${p.store}] added column ${c} to the SQLite source`); } finally { await writable.close(); }
        }
        return 0;
      }
      if (cmd === "prune-news") {
        if (Object.keys(readStoreMarker(env)).length || readCutoverMarker(env) || requestedStores(env).length) { log("prune-news: refused, the application already runs on MySQL"); return 1; }
        if (!flag("--yes")) { log("prune-news removes cached news rows whose link is over 500 characters from the identity SQLite file; add --yes to do it"); return 2; }
        const writable = SqliteDb.open(storeFile("identity")); // a writable handle on a source, for this one step
        try { log(`[identity] removed ${await pruneOverlongNews(writable)} cached news rows with a link over ${NEWS_LINK_MAX} characters`); } finally { await writable.close(); }
        return 0;
      }
      if ((cmd === "wipe" || cmd === "run") && (Object.keys(readStoreMarker(env)).length || readCutoverMarker(env) || requestedStores(env).length)) {
        log(`${cmd}: refused, the application already runs on these databases (a switch setting or record exists); they hold the live data`);
        return 1;
      }
      if (cmd === "wipe") {
        const names = await Promise.all(plans.map(async (p) => ((await p.target.get<{ d: string }>("SELECT DATABASE() AS d"))!).d));
        if ((value("--confirm") ?? "") !== names.join(",")) { log(`to empty the targets give --confirm ${names.join(",")}`); return 2; }
        for (const [i, p] of plans.entries()) log(`[${p.store}] emptied ${(await wipeTarget(p.target, names[i])).length} tables`);
        return 0;
      }
      if (cmd === "verify") {
        let ok = true;
        const out: unknown[] = [];
        for (const p of plans) { const v = await verifyStore(p); ok = ok && v.ok; out.push({ store: p.store, ...v }); log(`[${p.store}] ${v.ok ? "same" : "DIFFERENT: " + v.differing.join(", ")} (${v.tables} tables compared)`); }
        report.verify = out; save();
        return ok ? 0 : 1;
      }
      // plan and run: every store is planned first, so nothing is copied unless every store would be accepted
      const plain = await Promise.all(plans.map((p) => planStore(p, { digests: !flag("--no-digest") })));
      report.plan = plain;
      for (const r of plain) showPlan(r, log);
      const refused = plain.some((r) => r.refusals.length);
      if (cmd === "plan") { save(); log(refused ? "plan: REFUSED" : "plan: clean, a run would copy these tables"); return refused ? 1 : 0; }
      if (refused) { save(); log("run: refused, nothing was copied"); return 1; }
      if (!flag("--yes")) { log("run: add --yes to copy"); return 2; }
      if (!windowActive(env)) { log("run: refused, the read-only window is not on (npm run cutover -- window on); the sources could change while they are read"); return 1; }
      const done: CopyReport[] = [];
      for (const p of plans) {
        const r = await copyStore(p, { finish: finishStore });
        done.push(r);
        log(`[${p.store}] copied ${r.copied_rows} rows in ${r.copy_ms} ms, verified in ${r.verify.ms} ms: ${r.verify.ok ? "same" : "DIFFERENT " + r.verify.differing.join(", ")}${r.finish ? "; " + r.finish : ""}; triggers put back: ${r.triggers_restored.length}`);
      }
      report.copy = done; save();
      const ok = done.every((r) => r.verify.ok);
      log(ok ? "run: done. Switching the application to MySQL is a separate step (docs/backend/CUTOVER.md); the window stays on until you switch it off." : "run: verification FAILED; leave the application on SQLite, switch the window off and read the report");
      return ok ? 0 : 1;
    } finally { await close(); }
  } catch (e) {
    if (e instanceof CutoverRefused || e instanceof RollbackRefused) { log(e.message); return 1; }
    log("cutover failed: " + (e as Error).message);
    return 2;
  }
}

if (/cutover\.(ts|cjs)$/.test(process.argv[1] ?? "")) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(String((e as Error).message)); process.exit(2); });
