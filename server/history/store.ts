/**
 * History store: a projection of the election, people and geo JSON that is authoritative in git. It adds what flat JSON cannot: per-election
 * results joined to the boundary version in force, office-holder validity intervals that survive rebuilds, and an append-only
 * dataset_revisions log (checksum, row counts, source, licence, asOf, previous revision, diff summary) written whenever an ingest or refresh
 * changes a dataset. Public data only: no civic (citizen) data ever enters this store. See docs/HISTORY_STORE.md.
 *
 * Engine (S-254): a local SQLite file (HISTORY_DB, default data/history.db) unless HISTORY_DB_URL names a MySQL database. Both go through
 * the async data layer (server/data/repos/history.ts).
 *
 * Rebuilding empties and refills the PROJECTION tables from JSON in one transaction; dataset_revisions, office_holders (validity intervals)
 * and manual_corrections are never wiped except by --reset, which deletes the SQLite file and is refused for MySQL.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { migrate, MysqlDb, parseMysqlUrl, SqliteDb, type Db, type Param } from "../data";
import { HistoryStore, historyMigrations, type HolderValues } from "../data/repos/history";

export { HISTORY_SCHEMA_VERSION } from "../data/repos/history";
export const defaultHistoryDb = (root = process.cwd()): string => path.resolve(root, process.env.HISTORY_DB || path.join("data", "history.db"));
export const historyDbUrl = (): string | null => process.env.HISTORY_DB_URL || null;

let shared: { url: string; db: MysqlDb } | null = null;
/** The MySQL history database of HISTORY_DB_URL: one small pool per process. */
export function historyMysql(url: string): MysqlDb {
  if (shared?.url !== url) {
    void shared?.db.close();
    shared = { url, db: new MysqlDb({ ...parseMysqlUrl(url), poolSize: 4 }) };
  }
  return shared.db;
}
export async function closeHistoryMysql(): Promise<void> { const s = shared; shared = null; await s?.db.close(); }

export const migrateHistory = (db: Db) => migrate(db, historyMigrations(), { lockName: "pp_history_migrate" });

/** Open a SQLite history file. Writable handles are created and migrated; the caller closes the handle. */
export async function openHistoryDb(file: string, opts: { readOnly?: boolean } = {}): Promise<Db> {
  if (opts.readOnly) return SqliteDb.open(file, { readOnly: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = SqliteDb.open(file);
  try { await migrateHistory(db); } catch (e) { await db.close(); throw e; }
  return db;
}

/* ---------------- source datasets ---------------- */

interface Spec { dataset: string; rel: string; licence: string; source: string; provenance: string; count: (j: unknown) => number | null }
const arr = (v: unknown, ...keys: string[]): number | null => {
  if (Array.isArray(v)) return v.length;
  const o = v as Record<string, unknown> | null;
  for (const k of keys) if (o && Array.isArray(o[k])) return (o[k] as unknown[]).length;
  return null;
};
/** Reference datasets that are not in data/generated/manifest.json. Manifest datasets supply their own metadata. */
const EXTRA: Spec[] = [
  { dataset: "people-office-holders", rel: "data/reference/people/office-holders.json", licence: "wikipedia-cc-by-sa", source: "English Wikipedia, Wikidata, news reports (cited per record)", provenance: "hand-curated", count: (v) => arr(v, "records") },
  { dataset: "history-byelections", rel: "data/reference/history/byelections.json", licence: "project-derived", source: "TCPD / ECI results (see file)", provenance: "TCPD", count: (v) => arr(v, "records") },
  { dataset: "history-party-switches", rel: "data/reference/history/party-switches.json", licence: "project-derived", source: "Cited news and Wikipedia pages (per record)", provenance: "hand-curated", count: (v) => arr(v, "records") },
];

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const readJson = <T>(root: string, rel: string, fallback: T): T => {
  try { return JSON.parse(fs.readFileSync(path.join(root, rel), "utf8")) as T; } catch { return fallback; }
};
const js = (v: unknown) => JSON.stringify(v ?? []);

interface ManifestEntry { id: string; path: string; rows?: number; asOf?: string; provenance?: string; sources?: string[]; licences?: string[] }

function specs(root: string): Spec[] {
  const man = readJson<{ datasets?: ManifestEntry[] }>(root, "data/generated/manifest.json", {});
  const out: Spec[] = (man.datasets ?? []).map((d) => ({
    dataset: d.id, rel: d.path, licence: (d.licences ?? []).join(", "), source: (d.sources ?? []).join(" "), provenance: d.provenance ?? "",
    count: () => (typeof d.rows === "number" ? d.rows : null),
  }));
  const have = new Set(out.map((s) => s.dataset));
  return [...out, ...EXTRA.filter((e) => !have.has(e.dataset))];
}

export interface RecordedRevision { dataset: string; revisionId: number; previousRevisionId: number | null; sha256: string }
export interface BuildReport {
  dbPath: string; trigger: string; revisions: RecordedRevision[]; unchanged: number; missing: string[];
  counts: Record<string, number>; reset: boolean;
}

/** Record one revision per dataset whose file checksum differs from its latest revision (append-only). */
export async function recordRevisions(store: HistoryStore, root: string, trigger: string, now: Date): Promise<{ revisions: RecordedRevision[]; unchanged: number; missing: string[] }> {
  const revisions: RecordedRevision[] = [];
  const missing: string[] = [];
  let unchanged = 0;
  const man = readJson<{ datasets?: ManifestEntry[] }>(root, "data/generated/manifest.json", {});
  const asOfOf = new Map((man.datasets ?? []).map((d) => [d.id, d.asOf]));
  for (const s of specs(root)) {
    const file = path.join(root, s.rel);
    if (!fs.existsSync(file)) { missing.push(s.dataset); continue; }
    const buf = fs.readFileSync(file);
    const sum = sha256(buf);
    const prev = await store.latestRevision(s.dataset);
    if (prev && prev.sha256 === sum) { unchanged++; continue; }
    let parsed: unknown = null;
    try { parsed = JSON.parse(buf.toString("utf8")); } catch { /* not JSON: row count unknown */ }
    const rows = parsed ? s.count(parsed) : null;
    const fileAsOf = (parsed as { asOf?: string } | null)?.asOf;
    const asOf = asOfOf.get(s.dataset) ?? (typeof fileAsOf === "string" ? fileAsOf : null);
    const before = prev?.row_count == null ? null : Number(prev.row_count);
    const diff = { first: !prev, rowsBefore: before, rowsAfter: rows, rowDelta: before != null && rows != null ? rows - before : null, sha256Before: prev?.sha256 ?? null };
    const previous = prev ? Number(prev.id) : null;
    const id = await store.addRevision({ dataset: s.dataset, path: s.rel, sha256: sum, bytes: buf.length, row_count: rows, source: s.source, licence: s.licence, provenance: s.provenance, as_of: asOf, trigger, created_at: now.toISOString(), previous_revision_id: previous, diff_summary: JSON.stringify(diff) });
    revisions.push({ dataset: s.dataset, revisionId: id, previousRevisionId: previous, sha256: sum });
  }
  return { revisions, unchanged, missing };
}

/* ---------------- projections ---------------- */

interface Row { state: string; year: number; type: string; acNo: number; acName?: string; candidate: string; party: string; votes: number; position?: number; validVotes?: number; electors?: number; provenance?: string; comparability?: string }
interface BoundarySet { id: string; valid_from: string; valid_to: string | null }

/** Boundary set whose [valid_from, valid_to] years contain the election year (elections here carry a year, not a date). */
export function boundaryVersionForYear(sets: BoundarySet[], year: number): string | null {
  const hit = sets.filter((s) => Number(s.valid_from.slice(0, 4)) <= year && (!s.valid_to || year <= Number(s.valid_to.slice(0, 4))))
    .sort((a, b) => b.valid_from.localeCompare(a.valid_from))[0];
  return hit?.id ?? null;
}

async function projectElections(store: HistoryStore, root: string): Promise<number> {
  const main = readJson<{ results?: Row[] }>(root, "data/generated/elections.json", {}).results ?? [];
  const pre = readJson<{ results?: Row[] }>(root, "data/generated/history/prebifurcation.json", {}).results ?? [];
  const sets = readJson<{ sets?: BoundarySet[] }>(root, "data/generated/geo/versions.json", {}).sets ?? [];
  const parties = readJson<{ parties?: { code: string; aliases?: string[] }[] }>(root, "data/reference/parties.json", {}).parties ?? [];
  const alias = new Map<string, string>();
  for (const p of parties) { alias.set(p.code.toUpperCase(), p.code); for (const a of p.aliases ?? []) alias.set(a.toUpperCase(), p.code); }
  const eid = (r: Row) => `${r.state}-${r.year}-${r.type}`;
  const mainIds = new Set(main.map(eid));
  const rows = [...main, ...pre.filter((r) => !mainIds.has(eid(r)))];

  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${eid(r)}#${r.acNo}`;
    const g = groups.get(k);
    if (g) g.push(r); else groups.set(k, [r]);
  }
  const seen = new Map<string, { seats: Set<number>; rows: number; r: Row }>();
  // The election row must exist before its results (foreign key), so create elections first.
  for (const [k, list] of groups) {
    const id = k.slice(0, k.indexOf("#"));
    const e = seen.get(id) ?? { seats: new Set<number>(), rows: 0, r: list[0] };
    e.seats.add(list[0].acNo); e.rows += list.length; seen.set(id, e);
  }
  await store.insertRows("elections", ["id", "state", "year", "type", "boundary_version", "comparability", "provenance", "seats", "rows"],
    [...seen].map(([id, e]) => [id, e.r.state, e.r.year, e.r.type, boundaryVersionForYear(sets, e.r.year), e.r.comparability ?? null, e.r.provenance ?? null, e.seats.size, e.rows]));
  const seats = new Map<string, Param[]>(); // the first name seen for a seat under a boundary version is kept
  const results: Param[][] = [];
  for (const [k, list] of groups) {
    const id = k.slice(0, k.indexOf("#"));
    const first = list[0];
    const bv = boundaryVersionForYear(sets, first.year) ?? "unknown";
    const seat = JSON.stringify([first.state, first.type, first.acNo, bv]);
    if (!seats.has(seat)) seats.set(seat, [first.state, first.type, first.acNo, bv, first.acName ?? `#${first.acNo}`]);
    const valid = list.find((x) => x.validVotes)?.validVotes ?? list.reduce((s, x) => s + x.votes, 0);
    const ranked = list.filter((x) => x.party !== "NOTA").sort((a, b) => (a.position ?? 99) - (b.position ?? 99) || b.votes - a.votes);
    const margin = ranked.length > 1 ? ranked[0].votes - ranked[1].votes : null;
    for (const x of list) {
      const nota = x.party === "NOTA" ? 1 : 0;
      results.push([id, x.acNo, x.acName ?? null, x.candidate, x.party, nota ? "NOTA" : (alias.get(x.party.toUpperCase()) ?? x.party), x.votes, x.position ?? null,
        valid ? Math.round((x.votes / valid) * 10000) / 100 : null, nota, !nota && ranked[0] === x ? margin : null, valid || null, x.electors ?? null]);
    }
  }
  await store.insertRows("constituencies", ["state", "type", "ac_no", "boundary_version", "name"], [...seats.values()]);
  await store.insertRows("results", ["election_id", "ac_no", "ac_name", "candidate", "party", "party_code", "votes", "position", "share_pct", "is_nota", "margin", "valid_votes", "electors"], results);
  return rows.length;
}

async function projectParties(store: HistoryStore, root: string): Promise<void> {
  const p = readJson<{ parties?: { code: string; name?: { en?: string; te?: string | null }; color?: string; foundedYear?: number; wikidata?: string }[] }>(root, "data/reference/parties.json", {});
  const byCode = new Map<string, Param[]>();
  for (const x of p.parties ?? []) byCode.set(x.code, [x.code, x.name?.en ?? null, x.name?.te ?? null, x.color ?? null, x.foundedYear ?? null, x.wikidata ?? null]);
  await store.insertRows("parties", ["code", "name_en", "name_te", "color", "founded_year", "wikidata"], [...byCode.values()]);
  const a = readJson<{ records?: { key: string; groups?: { name: string; parties: string[]; kind?: string; confidence?: string; sources?: string[] }[] }[] }>(root, "data/reference/alliances.json", {});
  const rows: Param[][] = [];
  for (const r of a.records ?? []) for (const g of r.groups ?? []) for (const code of g.parties) rows.push([r.key, g.name, code, g.kind ?? null, g.confidence ?? null, js(g.sources)]);
  await store.insertRows("party_alliances", ["election_id", "alliance", "party_code", "kind", "confidence", "sources"], rows);
}

async function projectEvents(store: HistoryStore, root: string): Promise<void> {
  const b = readJson<{ records?: Record<string, unknown>[] }>(root, "data/reference/history/byelections.json", {});
  const n = (v: unknown) => (v == null ? null : (v as number));
  const s = (v: unknown) => (v == null ? null : String(v));
  const by = new Map<string, Param[]>();
  for (const r of b.records ?? []) by.set(String(r.id), [String(r.id), s(r.state), s(r.type), n(r.acNo), s(r.seat), s(r.date), s(r.kind), s(r.cause), s(r.winner), s(r.party), n(r.margin), n(r.marginPct), n(r.validVotes), n(r.electors), n(r.turnoutPct), r.verified ? 1 : 0, js(r.sources)]);
  await store.insertRows("by_elections", ["id", "state", "type", "ac_no", "seat", "date", "kind", "cause", "winner", "party", "margin", "margin_pct", "valid_votes", "electors", "turnout_pct", "verified", "sources"], [...by.values()]);
  const sw = readJson<{ records?: { id: string; person: string; state: string; constituency?: { type?: string; acNo?: number; name?: string }; from: string; to: string; date: string; status: string; verified: boolean; sources: unknown[] }[] }>(root, "data/reference/history/party-switches.json", {});
  const switches = new Map<string, Param[]>();
  for (const r of sw.records ?? []) switches.set(r.id, [r.id, r.person, r.state, r.constituency?.type ?? null, r.constituency?.acNo ?? null, r.constituency?.name ?? null, r.from, r.to, r.date, r.status, r.verified ? 1 : 0, js(r.sources)]);
  await store.insertRows("party_switches", ["id", "person", "state", "type", "ac_no", "constituency", "from_party", "to_party", "date", "status", "verified", "sources"], [...switches.values()]);
}

interface Holder { id: string; state: string; role: string; person: string; party?: string; start: string; constituency?: string; confidence?: string; wikidata?: string | null; sources?: string[] }

/** Upserts office holders by slot. A slot whose person/start changed closes the old row at the new start date; a slot that disappeared is
 *  marked not current (end date unknown). Nothing is deleted, so validity intervals accumulate across rebuilds. */
async function projectOfficeHolders(store: HistoryStore, root: string, revId: number | null): Promise<void> {
  const recs = readJson<{ records?: Holder[] }>(root, "data/reference/people/office-holders.json", {}).records ?? [];
  const slots = new Set<string>();
  for (const r of recs) {
    slots.add(r.id);
    const same = await store.holder(r.id, r.person, r.start);
    for (const c of await store.currentHolders(r.id)) {
      if (c.person === r.person && c.start_date === r.start) continue;
      await store.closeHolder(Number(c.id), r.start, revId);
    }
    const v: HolderValues = { party: r.party ?? null, constituency: r.constituency ?? null, confidence: r.confidence ?? null, wikidata: r.wikidata ?? null, sources: js(r.sources) };
    if (same) await store.refreshHolder(Number(same.id), v, revId);
    else await store.addHolder(r.id, r.state, r.role, r.person, r.start, v, revId);
  }
  for (const c of await store.currentSlots()) if (!slots.has(c.slot_id)) await store.retireHolder(Number(c.id));
}

/** Idempotent importer: records revisions for changed datasets, then rebuilds the projections from the JSON in git. */
export async function buildHistory(opts: { root?: string; dbPath?: string; db?: Db; reset?: boolean; trigger?: string; now?: Date } = {}): Promise<BuildReport> {
  const root = opts.root ?? process.cwd();
  const url = !opts.db && !opts.dbPath ? historyDbUrl() : null;
  const remote = opts.db?.engine === "mysql" || !!url;
  const reset = !!opts.reset;
  if (reset && (remote || opts.db)) throw new Error("--reset only deletes a SQLite history file; a MySQL history database is never dropped by this tool");
  const dbPath = opts.db ? `(${opts.db.engine} history database)` : url ? `mysql:${parseMysqlUrl(url).database}` : opts.dbPath ?? defaultHistoryDb(root);
  if (reset) for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
  const db = opts.db ?? (url ? historyMysql(url) : await openHistoryDb(dbPath));
  const now = opts.now ?? new Date();
  const trigger = opts.trigger ?? "build";
  try {
    if (opts.db || url) await migrateHistory(db);
    return await db.tx(async (tx) => {
      const store = new HistoryStore(tx);
      await store.lockBuild();
      const rec = await recordRevisions(store, root, trigger, now);
      await store.clearProjections();
      const nRows = await projectElections(store, root);
      await projectParties(store, root);
      await projectEvents(store, root);
      const ohRev = rec.revisions.find((r) => r.dataset === "people-office-holders")?.revisionId
        ?? Number((await store.latestRevision("people-office-holders"))?.id ?? 0);
      await projectOfficeHolders(store, root, ohRev || null);
      await store.setMeta("projected_at", now.toISOString());
      const counts: Record<string, number> = { result_rows: nRows };
      for (const t of ["elections", "constituencies", "results", "parties", "party_alliances", "by_elections", "party_switches", "office_holders", "dataset_revisions"] as const) counts[t] = await store.count(t);
      return { dbPath, trigger, revisions: rec.revisions, unchanged: rec.unchanged, missing: rec.missing, counts, reset };
    });
  } finally { if (!opts.db && !url) await db.close(); }
}

/** Has this MySQL database ever been built? */
export async function historyBuiltOn(db: Db): Promise<boolean> {
  if (db.engine === "mysql" && !(await db.get("SELECT 1 AS x FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'history_meta'"))) return false;
  return !!(await new HistoryStore(db).meta("projected_at"));
}

/** Refresh hook: guarded and never throws. Only records when a history store already exists (or HISTORY_AUTO_RECORD=1), so a fresh
 *  checkout that never ran `npm run history:build` is not given a database as a side effect of refreshing data. */
export async function recordRefreshRevision(root: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; recorded?: number; skipped?: string; error?: string }> {
  try {
    if (env.HISTORY_AUTO_RECORD === "0") return { ok: true, skipped: "disabled" };
    if (env.HISTORY_AUTO_RECORD !== "1") {
      const url = historyDbUrl();
      if (url ? !(await historyBuiltOn(historyMysql(url))) : !fs.existsSync(defaultHistoryDb(root))) return { ok: true, skipped: "no history database" };
    }
    const r = await buildHistory({ root, trigger: "refresh" });
    return { ok: true, recorded: r.revisions.length };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

/** Audit trail for a manual correction applied to the JSON sources (the JSON stays authoritative; this records who/why). */
export async function recordCorrection(db: Db, c: { actor: string; table: string; key: string; field: string; oldValue?: string | null; newValue?: string | null; reason: string; sourceUrl?: string }, now: Date = new Date()): Promise<number> {
  if (!c.reason.trim() || !c.actor.trim()) throw new Error("a correction needs an actor and a reason");
  return new HistoryStore(db).addCorrection({ at: now.toISOString(), actor: c.actor, table_name: c.table, record_key: c.key, field: c.field, old_value: c.oldValue ?? null, new_value: c.newValue ?? null, reason: c.reason, source_url: c.sourceUrl ?? null });
}
