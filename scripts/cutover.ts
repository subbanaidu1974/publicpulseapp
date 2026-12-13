/**
 * The cutover tool (S-256): SQLite stores to MySQL. Read docs/backend/CUTOVER.md first. The SQLite files are only read, with one exception:
 * `prepare` adds the columns the legacy code creates lazily (ivr_call.dialect) to a file that does not have them yet.
 *
 *   npm run cutover -- prepare              create the tables in the four MySQL databases (migrations) and add those columns; safe to repeat
 *   npm run cutover -- plan [--no-digest]   dry run: counts, digests and every reason the run would be refused. Exit 1 when refused.
 *   npm run cutover -- window on|off|status the read-only window (writes answer 503). `off` is also the rollback.
 *   npm run cutover -- run --yes            copy, verify and finish all four stores. Refuses unless the window is on and the plan is clean.
 *   npm run cutover -- verify               compare counts and digests again
 *   npm run cutover -- rollback             window off; the SQLite stores were only read, the application never moved
 *   npm run cutover -- wipe --confirm a,b,c,d   empty the four MySQL databases (rehearsals only); names must match the real databases
 * Add --report <file> to write the JSON report. Exit codes: 0 done, 1 refused or verification failed, 2 usage or configuration.
 *
 * Sources: the files of CIVIC_IDENTITY_DB / CIVIC_ISSUES_DB / CIVIC_SURVEY_DB / CIVIC_AUDIT_DB (or derived from CIVIC_DB).
 * Targets: PP_DB_IDENTITY_URL / PP_DB_ISSUES_URL / PP_DB_SURVEY_URL / PP_DB_AUDIT_URL (+ _PASSWORD, PP_DB_TLS_CA) as server/data/secrets.ts reads them.
 * The user in those URLs needs CREATE/DROP TRIGGER on its database for `run` (the load takes the insert triggers off and puts them back).
 */
import fs from "node:fs";
import { getKeys } from "../server/civic/core";
import { storeFile } from "../server/civic/core/stores";
import { readStoreMarker, requestedStores } from "../server/civic/core/storeSwitch";
import { readCutoverMarker } from "../server/data/auditCutoverGuard";
import { MysqlDb, SqliteDb, migrate, mysqlConfigFromEnv, type Db } from "../server/data";
import { AuditStore } from "../server/data/repos/audit";
import { CUTOVER_STORES, CutoverRefused, addLazyColumns, copyStore, planStore, verifyStore, wipeTarget, type CopyReport, type CutoverStore, type StorePlan, type StoreReport } from "../server/data/cutover";
import { auditMigrations } from "../server/data/schema/audit";
import { identityMysqlMigrations } from "../server/data/schema/identity";
import { issuesMysqlMigrations } from "../server/data/schema/issues";
import { surveyMysqlMigrations } from "../server/data/schema/survey";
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
    if (!cmd || !["prepare", "plan", "run", "verify", "wipe"].includes(cmd)) { log("usage: tsx scripts/cutover.ts prepare|plan|run|verify|window|rollback|wipe (see the header of this file)"); return 2; }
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
    if (e instanceof CutoverRefused) { log(e.message); return 1; }
    log("cutover failed: " + (e as Error).message);
    return 2;
  }
}

if (/cutover\.(ts|cjs)$/.test(process.argv[1] ?? "")) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(String((e as Error).message)); process.exit(2); });
