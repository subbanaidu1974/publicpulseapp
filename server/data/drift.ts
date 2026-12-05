/**
 * Schema drift check against a live MySQL database (S-249). "Expected" is what the registered migrations really create: they are run into a
 * throw-away database on a reference server of the same MySQL version, and the two `information_schema` pictures are compared. No DDL is
 * parsed by hand, so there is no second description of the schema that could itself drift.
 *
 * The live database is only READ (information_schema and the `migrations` table). The checking user must be able to see every object: MySQL
 * hides from information_schema what a user has no privilege on, and triggers need the TRIGGER privilege.
 */
import crypto from "node:crypto";
import { checksumOf, migrate, type Migration } from "./migrate";
import { MysqlDb, type MysqlConfig } from "./mysqlAdapter";
import { ident, type Db } from "./types";

/** One line per schema object: "column persons.tier" -> a description of its definition. */
export type SchemaSnapshot = Map<string, string>;

export interface SchemaDiff { missing: string[]; extra: string[]; changed: { object: string; expected: string; actual: string }[] }
export interface DriftReport extends SchemaDiff {
  /** Migrations the code has that the live database has not applied. */
  pending: string[];
  /** Applied migrations whose text changed afterwards. */
  checksumDrift: string[];
  /** Migrations the live database records that this code does not know (an older release, or the wrong database). */
  unknownApplied: string[];
  ok: boolean;
}

type R = Record<string, unknown>;
const s = (v: unknown): string => (v === null || v === undefined ? "NULL" : String(v));

/** What information_schema says about the current database of `db`. */
export async function snapshotSchema(db: Db): Promise<SchemaSnapshot> {
  if (db.engine !== "mysql") throw new Error("the drift check reads information_schema and works on MySQL only");
  const out: SchemaSnapshot = new Map();
  for (const t of await db.all<R>("SELECT TABLE_NAME AS t, TABLE_TYPE AS ty, ENGINE AS e, TABLE_COLLATION AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"))
    out.set(`table ${s(t.t)}`, `${s(t.ty)} engine=${s(t.e)} collation=${s(t.c)}`);
  for (const c of await db.all<R>("SELECT TABLE_NAME AS t, COLUMN_NAME AS n, COLUMN_TYPE AS ty, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d, EXTRA AS x, COLLATION_NAME AS c, GENERATION_EXPRESSION AS g FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()"))
    out.set(`column ${s(c.t)}.${s(c.n)}`, `${s(c.ty)} nullable=${s(c.nul)} default=${s(c.d)} extra=${s(c.x)} collation=${s(c.c)} generated=${s(c.g)}`);
  const idx = new Map<string, string[]>();
  for (const i of await db.all<R>("SELECT TABLE_NAME AS t, INDEX_NAME AS n, NON_UNIQUE AS nu, COLUMN_NAME AS c, SUB_PART AS p, INDEX_TYPE AS ty, EXPRESSION AS ex FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX")) {
    const key = `index ${s(i.t)}.${s(i.n)}`;
    const parts = idx.get(key) ?? [`${Number(i.nu) ? "" : "unique "}${s(i.ty)}`];
    parts.push(`${i.c === null ? s(i.ex) : s(i.c)}${i.p === null ? "" : "(" + s(i.p) + ")"}`);
    idx.set(key, parts);
  }
  for (const [k, parts] of idx) out.set(k, `${parts[0]} on ${parts.slice(1).join(", ")}`);
  for (const c of await db.all<R>("SELECT t.TABLE_NAME AS t, c.CONSTRAINT_NAME AS n, c.CHECK_CLAUSE AS cl, t.ENFORCED AS en FROM information_schema.CHECK_CONSTRAINTS c JOIN information_schema.TABLE_CONSTRAINTS t ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND t.CONSTRAINT_TYPE = 'CHECK' WHERE c.CONSTRAINT_SCHEMA = DATABASE()"))
    out.set(`check ${s(c.t)}.${s(c.n)}`, `${s(c.cl)} enforced=${s(c.en)}`);
  for (const f of await db.all<R>("SELECT k.TABLE_NAME AS t, k.CONSTRAINT_NAME AS n, k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc, r.DELETE_RULE AS del, r.UPDATE_RULE AS upd FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME WHERE k.TABLE_SCHEMA = DATABASE()"))
    out.set(`foreign key ${s(f.t)}.${s(f.n)}.${s(f.c)}`, `references ${s(f.rt)}.${s(f.rc)} on delete ${s(f.del)} on update ${s(f.upd)}`);
  for (const g of await db.all<R>("SELECT TRIGGER_NAME AS n, EVENT_OBJECT_TABLE AS t, ACTION_TIMING AS w, EVENT_MANIPULATION AS e, ACTION_STATEMENT AS st FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()"))
    out.set(`trigger ${s(g.t)}.${s(g.n)}`, `${s(g.w)} ${s(g.e)} ${s(g.st)}`);
  return out;
}

export function diffSchemas(expected: SchemaSnapshot, actual: SchemaSnapshot): SchemaDiff {
  const diff: SchemaDiff = { missing: [], extra: [], changed: [] };
  for (const [k, v] of expected) {
    const a = actual.get(k);
    if (a === undefined) diff.missing.push(k);
    else if (a !== v) diff.changed.push({ object: k, expected: v, actual: a });
  }
  for (const k of actual.keys()) if (!expected.has(k)) diff.extra.push(k);
  diff.missing.sort(); diff.extra.sort(); diff.changed.sort((a, b) => a.object.localeCompare(b.object));
  return diff;
}

/**
 * Runs `migrations` into a new database `<prefix><random>` on the reference server, takes its picture and drops it again.
 * `like` gives the database default character set and collation to use (take them from the live database).
 */
export async function expectedSchema(reference: Omit<MysqlConfig, "database">, migrations: Migration[], opts: { prefix?: string; like?: { charset: string; collation: string } } = {}): Promise<SchemaSnapshot> {
  const name = ident((opts.prefix ?? "pp_drift_") + crypto.randomBytes(5).toString("hex"));
  const like = opts.like ?? { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" };
  const admin = new MysqlDb({ ...reference, database: "information_schema", poolSize: 1 });
  try {
    await admin.run(`CREATE DATABASE ${name} CHARACTER SET ${ident(like.charset)} COLLATE ${ident(like.collation)}`);
    const db = new MysqlDb({ ...reference, database: name, poolSize: 2 });
    try {
      await migrate(db, migrations, { lockName: name });
      return await snapshotSchema(db);
    } finally { await db.close(); await admin.run(`DROP DATABASE ${name}`); }
  } finally { await admin.close(); }
}

export async function checkDrift(live: Db, reference: Omit<MysqlConfig, "database">, migrations: Migration[], opts: { prefix?: string } = {}): Promise<DriftReport> {
  const like = await live.get<{ charset: string; collation: string }>("SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()");
  if (!like) throw new Error("the live database cannot be seen in information_schema (wrong name, or no privilege on it)");
  const mine = migrations.filter((m) => typeof m.sql === "string" || m.sql.mysql !== undefined);
  const actual = await snapshotSchema(live);
  const expected = await expectedSchema(reference, mine, { prefix: opts.prefix, like });
  const rows = actual.has("table migrations") ? await live.all<{ id: string; checksum: string }>("SELECT id, checksum FROM migrations") : [];
  const applied = new Map(rows.map((r) => [r.id, r.checksum]));
  const text = (m: Migration) => (typeof m.sql === "string" ? m.sql : m.sql.mysql!);
  const pending = mine.filter((m) => !applied.has(m.id)).map((m) => m.id);
  const checksumDrift = mine.filter((m) => applied.has(m.id) && applied.get(m.id) !== checksumOf(text(m))).map((m) => m.id);
  const unknownApplied = [...applied.keys()].filter((id) => !mine.some((m) => m.id === id)).sort();
  const diff = diffSchemas(expected, actual);
  const ok = !diff.missing.length && !diff.extra.length && !diff.changed.length && !pending.length && !checksumDrift.length && !unknownApplied.length;
  return { ...diff, pending, checksumDrift, unknownApplied, ok };
}

export function formatDrift(r: DriftReport): string {
  if (r.ok) return "no drift: the live schema matches the migrations";
  const lines: string[] = [];
  const list = (title: string, xs: string[]) => { if (xs.length) lines.push(title, ...xs.map((x) => "  " + x)); };
  list("pending migrations:", r.pending);
  list("applied migrations whose text changed:", r.checksumDrift);
  list("applied migrations this code does not know:", r.unknownApplied);
  list("missing from the live database:", r.missing);
  list("in the live database but in no migration:", r.extra);
  list("defined differently:", r.changed.map((c) => `${c.object}\n    expected ${c.expected}\n    actual   ${c.actual}`));
  return lines.join("\n");
}
