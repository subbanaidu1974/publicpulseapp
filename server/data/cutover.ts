import { AUDIT_GENESIS } from "./auditChain";
import { copyTables, digestTable, verifyTables } from "./copy";
import { ident, type Db } from "./types";

/**
 * The cutover tool (S-256): moves the four civic stores (identity, issues, survey, audit) from their SQLite files to MySQL and proves the copy.
 * It builds on copyTables / verifyTables (copy.ts) and adds what a real cutover needs around them:
 *
 *   plan     dry run. Reads the sources, writes nothing. Per store and table: rows and content digest of the source, what the target holds,
 *            and every reason the run would be refused (target not migrated, a target table that already has rows, a source table with rows
 *            and no home in the target, different columns). Exit code of the script is 1 when anything would be refused.
 *   copy     only for a plan without refusals. Tables go in foreign-key order. The BEFORE INSERT triggers of the target (for example the
 *            frozen-wording guard of the survey store, which refuses rows of a survey that is no longer a draft) are taken off for the load and
 *            put back, byte for byte, in every case, also when the copy fails; the tool compares the trigger list before and after.
 *   verify   row counts and an order-independent digest per table, source against target. Any difference is reported with its table.
 *   finish   store specific: the audit head is set to the end of the copied chain (the chain must verify, the head never moves backwards).
 *
 * The read-only window (readOnlyWindow.ts) is a separate switch: the script refuses `run` unless it is on, so the sources cannot change
 * while they are read. Rollback is switching the window off: the SQLite stores were only read and the application never moved.
 * Not done here, and said so in docs/backend/CUTOVER.md: pointing the running application at MySQL (the code still reads the legacy stores
 * for most modules), real data, and the two rehearsals the owner has to sign.
 */
export type CutoverStore = "identity" | "issues" | "survey" | "audit";
export const CUTOVER_STORES: CutoverStore[] = ["identity", "issues", "survey", "audit"];

/** Tables that belong to the migration runners themselves, never copied. */
const RUNNER_TABLES = new Set(["migrations"]);

export interface StorePlan { store: CutoverStore; source: Db; target: Db }
export interface TableLine { table: string; source_rows: number; source_digest: string; target_rows: number | null; copy: boolean; note?: string }
export interface StoreReport { store: CutoverStore; refusals: string[]; warnings: string[]; tables: TableLine[]; ordered: string[] }
export interface CopyReport extends StoreReport { copied_rows: number; copy_ms: number; triggers_restored: string[]; verify: { ok: boolean; differing: string[]; ms: number }; finish?: string }

export class CutoverRefused extends Error {
  constructor(public store: CutoverStore, public refusals: string[]) { super(`cutover of the ${store} store is refused: ${refusals.join("; ")}`); this.name = "CutoverRefused"; }
}

async function sourceTables(db: Db): Promise<string[]> {
  return (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name).filter((n) => !RUNNER_TABLES.has(n));
}
async function targetTables(db: Db): Promise<string[]> {
  return (await db.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name")).map((r) => r.n).filter((n) => !RUNNER_TABLES.has(n));
}
async function columns(db: Db, table: string): Promise<string[]> {
  if (db.engine === "sqlite") return (await db.all<{ name: string }>(`PRAGMA table_info(${ident(table)})`)).map((r) => r.name);
  return (await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [table])).map((r) => r.n);
}
const count = async (db: Db, table: string): Promise<number> => Number((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${db.engine === "mysql" ? "`" + ident(table) + "`" : ident(table)}`))!.n);

/** The longest news link the MySQL table holds (mhub_news.link is VARCHAR(500); the feed reader drops longer ones, but older rows exist). */
export const NEWS_LINK_MAX = 500;
const NEWS_HINT = "; these are cached news links the feed reader would not accept today: `npm run cutover -- prune-news --yes` removes them from the SQLite source";

/** Values the target column cannot hold: a VARCHAR column that is narrower than the longest value in the source. Found by the plan, not by a failed copy. */
async function overWidth(p: StorePlan, table: string): Promise<string[]> {
  const cols = await p.target.all<{ n: string; w: number }>("SELECT column_name AS n, character_maximum_length AS w FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND data_type = 'varchar'", [table]);
  const out: string[] = [];
  for (const c of cols) {
    const w = Number(c.w);
    const r = await p.source.get<{ c: number; m: number }>(`SELECT COUNT(*) AS c, MAX(LENGTH(${ident(c.n)})) AS m FROM ${ident(table)} WHERE LENGTH(${ident(c.n)}) > ?`, [w]);
    if (r && Number(r.c) > 0) out.push(`table ${table} column ${c.n}: ${Number(r.c)} rows are longer than the target allows (${w} characters; the longest is ${Number(r.m)})${table === "mhub_news" && c.n === "link" ? NEWS_HINT : ""}`);
  }
  return out;
}

/** Remove cached news rows whose link is longer than the MySQL table allows. Writes to the SQLite source: run only with the owner's yes. Returns how many rows went. */
export async function pruneOverlongNews(source: Db): Promise<number> {
  const r = await source.run("DELETE FROM mhub_news WHERE LENGTH(link) > ?", [NEWS_LINK_MAX]);
  return Number((r as { changes?: number } | undefined)?.changes ?? 0);
}

/** Tables in an order that fills parents before children (target foreign keys). Tables with no relation keep their alphabetical order. */
export async function foreignKeyOrder(target: Db, tables: string[]): Promise<string[]> {
  const fks = await target.all<{ t: string; r: string }>("SELECT table_name AS t, referenced_table_name AS r FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL");
  const want = new Set(tables), parents = new Map<string, Set<string>>();
  for (const { t, r } of fks) if (want.has(t) && want.has(r) && t !== r) (parents.get(t) ?? parents.set(t, new Set()).get(t)!).add(r);
  const out: string[] = [], done = new Set<string>();
  const visit = (t: string, stack: string[]): void => {
    if (done.has(t)) return;
    if (stack.includes(t)) throw new Error(`foreign keys form a cycle: ${[...stack, t].join(" -> ")}`);
    for (const p of [...(parents.get(t) ?? [])].sort()) visit(p, [...stack, t]);
    done.add(t); out.push(t);
  };
  for (const t of [...tables].sort()) visit(t, []);
  return out;
}

/** Columns the legacy code adds the first time it runs (channels/callstore.ts), so a file the new code has never opened does not have them. */
const LAZY_COLUMNS: { store: CutoverStore; table: string; column: string; type: string }[] = [{ store: "issues", table: "ivr_call", column: "dialect", type: "TEXT" }];

/**
 * The one write the tool ever makes to a source: add the columns above where they are missing, as the application itself would. `source` must be
 * a writable handle. Only `prepare` calls this; `plan`, `run` and `verify` open the sources read-only. Safe to repeat. Returns what was added.
 */
export async function addLazyColumns(store: CutoverStore, source: Db): Promise<string[]> {
  const added: string[] = [];
  for (const l of LAZY_COLUMNS.filter((x) => x.store === store)) {
    const have = await columns(source, l.table);
    if (!have.length || have.includes(l.column)) continue; // no table: there are no rows to move either
    await source.exec(`ALTER TABLE ${ident(l.table)} ADD COLUMN ${ident(l.column)} ${l.type}`);
    added.push(`${l.table}.${l.column}`);
  }
  return added;
}

/** Dry run of one store: nothing is written to either side. */
export async function planStore(p: StorePlan, opts: { digests?: boolean } = {}): Promise<StoreReport> {
  const refusals: string[] = [], warnings: string[] = [], tables: TableLine[] = [];
  const src = await sourceTables(p.source), tgt = new Set(await targetTables(p.target));
  if (!tgt.size) refusals.push("the target database has no tables: run its migrations first (npm run db:...)");
  for (const t of src) {
    const rows = await count(p.source, t);
    const line: TableLine = { table: t, source_rows: rows, source_digest: "", target_rows: null, copy: false };
    if (opts.digests !== false) line.source_digest = (await digestTable(p.source, t, await columns(p.source, t))).digest;
    if (!tgt.has(t)) {
      if (rows > 0) refusals.push(`table ${t} has ${rows} rows in the source and does not exist in the target`);
      else warnings.push(`table ${t} is empty in the source and does not exist in the target; skipped`);
      line.note = "no table in the target";
    } else {
      const a = await columns(p.source, t), b = await columns(p.target, t);
      line.target_rows = await count(p.target, t);
      if (a.join() !== b.join()) {
        const lazy = b.length > a.length && a.every((c, i) => b[i] === c) ? "; the legacy code adds some columns lazily (ivr_call.dialect): `npm run cutover -- prepare` adds it to the source file" : "";
        refusals.push(`table ${t} has different columns in the target (target: ${b.join()}; source: ${a.join()})${lazy}`); line.note = "columns differ";
      }
      else if (line.target_rows > 0) { refusals.push(`target table ${t} already has ${line.target_rows} rows; it is not overwritten`); line.note = "target not empty"; }
      else {
        const wide = await overWidth(p, t);
        if (wide.length) { refusals.push(...wide); line.note = "a value is too long for the target column"; } else line.copy = true;
      }
    }
    tables.push(line);
  }
  const ordered = refusals.length ? tables.filter((l) => l.copy).map((l) => l.table) : await foreignKeyOrder(p.target, tables.filter((l) => l.copy).map((l) => l.table));
  return { store: p.store, refusals, warnings, tables, ordered };
}

interface TriggerDef { name: string; table: string; timing: string; event: string; body: string }
async function insertTriggers(target: Db, tables: string[]): Promise<TriggerDef[]> {
  const want = new Set(tables);
  const rows = await target.all<{ name: string; tbl: string; timing: string; ev: string; body: string }>(
    "SELECT trigger_name AS name, event_object_table AS tbl, action_timing AS timing, event_manipulation AS ev, action_statement AS body FROM information_schema.triggers WHERE trigger_schema = DATABASE() ORDER BY trigger_name");
  return rows.filter((r) => want.has(r.tbl) && r.ev === "INSERT").map((r) => ({ name: r.name, table: r.tbl, timing: r.timing, event: r.ev, body: r.body }));
}
export async function triggerNames(target: Db): Promise<string[]> {
  return (await target.all<{ n: string }>("SELECT trigger_name AS n FROM information_schema.triggers WHERE trigger_schema = DATABASE() ORDER BY trigger_name")).map((r) => r.n);
}

/** Copy one store (after a clean plan), verify it and finish it. Throws CutoverRefused for a plan with refusals. */
export async function copyStore(p: StorePlan, opts: { batch?: number; finish?: (p: StorePlan) => Promise<string | undefined> } = {}): Promise<CopyReport> {
  const plan = await planStore(p);
  if (plan.refusals.length) throw new CutoverRefused(p.store, plan.refusals);
  const before = await triggerNames(p.target);
  const off = await insertTriggers(p.target, plan.ordered);
  const t0 = Date.now();
  let copied = 0, failure: unknown = null;
  try {
    for (const t of off) await p.target.exec(`DROP TRIGGER \`${ident(t.name)}\``);
    copied = (await copyTables(p.source, p.target, plan.ordered, { batch: opts.batch })).rows;
  } catch (e) { failure = e; }
  const restored: string[] = [];
  for (const t of off) {
    await p.target.exec(`CREATE TRIGGER \`${ident(t.name)}\` ${t.timing} ${t.event} ON \`${ident(t.table)}\` FOR EACH ROW ${t.body}`);
    restored.push(t.name);
  }
  const after = await triggerNames(p.target);
  if (before.join() !== after.join()) throw new Error(`the trigger list of the ${p.store} target changed during the copy (before: ${before.join(",")}; after: ${after.join(",")}); check it by hand before using this database`);
  if (failure) throw failure;
  const copyMs = Date.now() - t0;
  const v0 = Date.now();
  const verify = await verifyTables(p.source, p.target, plan.ordered);
  const report: CopyReport = { ...plan, copied_rows: copied, copy_ms: copyMs, triggers_restored: restored, verify: { ok: verify.ok, differing: verify.tables.filter((t) => !t.same).map((t) => t.table), ms: Date.now() - v0 } };
  if (verify.ok && opts.finish) report.finish = await opts.finish(p);
  return report;
}

/** Verify again, later or by someone else: counts and digests of every table the plan names. */
export async function verifyStore(p: StorePlan): Promise<{ ok: boolean; differing: string[]; tables: number }> {
  const names = await sourceTables(p.source);
  const tgt = new Set(await targetTables(p.target));
  const both = names.filter((n) => tgt.has(n));
  const v = await verifyTables(p.source, p.target, both);
  const missing = names.filter((n) => !tgt.has(n));
  const missingWithRows: string[] = [];
  for (const m of missing) if ((await count(p.source, m)) > 0) missingWithRows.push(m);
  return { ok: v.ok && !missingWithRows.length, differing: [...v.tables.filter((t) => !t.same).map((t) => t.table), ...missingWithRows], tables: both.length };
}

/** Columns a release that does not know them can leave out of every INSERT: MySQL fills them in. */
async function fillableColumns(db: Db, table: string): Promise<Set<string>> {
  return new Set((await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND (is_nullable = 'YES' OR column_default IS NOT NULL)", [table])).map((r) => r.n));
}

/**
 * Tables and columns of the source store that the target lacks or has differently. Empty means this release can run on the target.
 * `newerTarget` is for a MySQL target that a newer release has migrated (a rollback): it may then have columns this release does not know,
 * as long as each is nullable or has a default. Every column this release does know must still be there, under its name and in its order.
 */
export async function schemaGaps(source: Db, target: Db, opts: { newerTarget?: boolean } = {}): Promise<string[]> {
  const have = new Set(await targetTables(target));
  const gaps: string[] = [];
  for (const t of await sourceTables(source)) {
    if (!have.has(t)) { gaps.push(`table ${t} is missing`); continue; }
    const mine = await columns(source, t);
    // a column the application adds on first use is in MySQL but not yet in the file of a server that has not used it: every new server of a cluster
    const late = LAZY_COLUMNS.filter((l) => l.table === t && !mine.includes(l.column)).map((l) => l.column);
    const added = opts.newerTarget ? await fillableColumns(target, t) : new Set<string>();
    const theirs = (await columns(target, t)).filter((c) => !late.includes(c) && (mine.includes(c) || !added.has(c)));
    if (mine.join() !== theirs.join()) gaps.push(`table ${t} has different columns`);
  }
  return gaps;
}

/**
 * Empty the target tables of one store (only for repeating a rehearsal). The caller must name the database it expects to empty. TRUNCATE does
 * not fire the append-only triggers, and the whole thing runs on ONE connection so the foreign key switch applies to every statement.
 * The audit head goes back to the start of the chain.
 */
export async function wipeTarget(target: Db, expectedDatabase: string): Promise<string[]> {
  const db = await target.get<{ d: string }>("SELECT DATABASE() AS d");
  if (!db || db.d !== expectedDatabase) throw new Error(`refusing to empty: the target database is ${db?.d ?? "unknown"}, not ${expectedDatabase}`);
  const tables = await targetTables(target);
  await target.tx(async (tx) => {
    await tx.exec("SET FOREIGN_KEY_CHECKS = 0");
    try {
      for (const t of tables) if (t !== "audit_head") await tx.exec(`TRUNCATE TABLE \`${ident(t)}\``);
      if (tables.includes("audit_head")) await tx.run("UPDATE audit_head SET seq = 0, hash = ?", [AUDIT_GENESIS]);
    } finally { await tx.exec("SET FOREIGN_KEY_CHECKS = 1"); }
  });
  return tables;
}
