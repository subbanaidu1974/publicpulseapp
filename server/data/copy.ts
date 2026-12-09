import crypto from "node:crypto";
import { ident, type Db, type Param } from "./types";

/**
 * Copy and verify tables between two databases (S-250; the cutover itself is S-256). `copyTables` moves every row of the named tables from
 * `from` (the SQLite store) to `to` (MySQL) in batches inside one transaction per table, and refuses a target table that already has rows.
 * `verifyTables` compares row counts and an order-independent content digest per table, so a changed, missing or extra row is reported with
 * the table name. Values are compared as text (a number and its decimal string match), which is how both engines return them to the app.
 * This does not lock the source: run it against a stopped or read-only store (docs/backend/DATA_MODEL_MYSQL.md, cutover).
 */
export interface TableReport { table: string; rows: number; digest: string }
export interface CopyResult { tables: TableReport[]; rows: number }
export interface VerifyResult { ok: boolean; tables: { table: string; from: TableReport; to: TableReport; same: boolean }[] }

const q = (name: string, db: Db): string => (ident(name), db.engine === "mysql" ? "`" + name + "`" : name);

async function columnsOf(db: Db, table: string): Promise<string[]> {
  if (db.engine === "sqlite") return (await db.all<{ name: string }>(`PRAGMA table_info(${ident(table)})`)).map((r) => r.name);
  return (await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [table])).map((r) => r.n);
}

/** Primary key columns in key order (empty when the table has none): what the rows are paged by. */
async function keyOf(db: Db, table: string): Promise<string[]> {
  if (db.engine === "sqlite") return (await db.all<{ name: string; pk: number }>(`PRAGMA table_info(${ident(table)})`)).filter((r) => r.pk > 0).sort((a, b) => a.pk - b.pk).map((r) => r.name);
  return (await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = 'PRIMARY' ORDER BY seq_in_index", [table])).map((r) => r.n);
}

const canon = (v: unknown): string => (v === null || v === undefined ? "\u0000null" : typeof v === "bigint" || typeof v === "number" ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString("base64") : String(v));

/** SQLite lets a NULL into a primary key column that is not declared NOT NULL; `>` would skip that row, so such a table is paged the old way. */
async function nullInKey(db: Db, table: string, key: string[]): Promise<boolean> {
  if (db.engine !== "sqlite") return false; // MySQL primary key columns are always NOT NULL
  return !!(await db.get(`SELECT 1 AS x FROM ${q(table, db)} WHERE ${key.map((c) => `${q(c, db)} IS NULL`).join(" OR ")} LIMIT 1`));
}

/** "The key is after these values", written so that each engine answers it with a range read of the primary key. */
function after(db: Db, key: string[], last: Param[]): { sql: string; params: Param[] } {
  const k = key.map((c) => q(c, db));
  if (k.length === 1) return { sql: `${k[0]} > ?`, params: last };
  if (db.engine === "sqlite") return { sql: `(${k.join(", ")}) > (${k.map(() => "?").join(", ")})`, params: last };
  // MySQL does not use an index for a row comparison with ">", so it is written out: k1 > v1 OR (k1 = v1 AND k2 > v2) OR ...
  const params: Param[] = [];
  const sql = k.map((col, i) => { params.push(...last.slice(0, i + 1)); return "(" + [...k.slice(0, i).map((c) => `${c} = ?`), `${col} > ?`].join(" AND ") + ")"; }).join(" OR ");
  return { sql, params };
}

/**
 * Every row of a table in batches. With a primary key each batch starts after the last key of the one before (keyset paging), so the time grows
 * with the rows and not with their square. ORDER BY and `>` both use the key column's own collation, so a walk is complete on each engine; the
 * two sides may walk in different orders (collations differ), which the order-independent digest allows. Without a primary key (or with a NULL
 * in one) the table is paged with OFFSET, as before.
 */
async function* rowsOf(db: Db, table: string, cols: string[], batch: number, key: string[]): AsyncGenerator<Record<string, unknown>[]> {
  const keyset = key.length > 0 && !(await nullInKey(db, table, key));
  const order = (key.length ? key : cols).map((c) => q(c, db)).join(", ");
  const sel = [...cols, ...(keyset ? key.filter((c) => !cols.includes(c)) : [])].map((c) => q(c, db)).join(", ");
  let last: Param[] | undefined;
  for (let off = 0; ; off += batch) {
    const from: { sql: string; params: Param[] } | undefined = last && after(db, key, last);
    const rows: Record<string, unknown>[] = await db.all<Record<string, unknown>>(
      `SELECT ${sel} FROM ${q(table, db)}${from ? ` WHERE ${from.sql}` : ""} ORDER BY ${order} LIMIT ${batch}${keyset ? "" : ` OFFSET ${off}`}`, from?.params);
    if (!rows.length) return;
    yield rows;
    if (rows.length < batch) return;
    if (keyset) last = key.map((c) => rows[rows.length - 1][c] as Param);
  }
}

export async function digestTable(db: Db, table: string, cols: string[], batch = 1000): Promise<TableReport> {
  let rows = 0; let acc = 0n;
  const MOD = 1n << 128n;
  for await (const chunk of rowsOf(db, table, cols, batch, await keyOf(db, table))) {
    for (const r of chunk) {
      rows++;
      const h = crypto.createHash("sha256").update(JSON.stringify(cols.map((c) => canon(r[c])))).digest();
      acc = (acc + BigInt("0x" + h.subarray(0, 16).toString("hex"))) % MOD; // order-independent: the sum of per-row digests
    }
  }
  return { table, rows, digest: acc.toString(16).padStart(32, "0") };
}

export async function copyTables(from: Db, to: Db, tables: string[], opts: { batch?: number } = {}): Promise<CopyResult> {
  const batch = opts.batch ?? 200;
  const out: TableReport[] = []; let total = 0;
  for (const table of tables) {
    ident(table);
    const cols = await columnsOf(from, table);
    if (!cols.length) throw new Error(`copy: table ${table} does not exist in the source`);
    const have = await to.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(table, to)}`);
    if (Number(have?.n ?? 0) > 0) throw new Error(`copy: target table ${table} already has rows; it is not overwritten`);
    const toCols = await columnsOf(to, table);
    if (toCols.join() !== cols.join()) throw new Error(`copy: table ${table} has different columns in the target (${toCols.join()} vs ${cols.join()})`);
    const colSql = cols.map((c) => q(c, to)).join(", ");
    let n = 0;
    try {
      await to.tx(async (tx) => {
        for await (const chunk of rowsOf(from, table, cols, batch, await keyOf(from, table))) {
          const params: Param[] = [];
          for (const r of chunk) for (const c of cols) params.push((r[c] ?? null) as Param);
          await tx.run(`INSERT INTO ${q(table, to)} (${colSql}) VALUES ${chunk.map(() => "(" + cols.map(() => "?").join(", ") + ")").join(", ")}`, params);
          n += chunk.length;
        }
      });
    } catch (e) { throw new Error(`copy: table ${table} failed after ${n} rows (nothing from this table was kept): ${(e as Error).message}`); }
    total += n;
    out.push({ table, rows: n, digest: "" });
  }
  return { tables: out, rows: total };
}

export async function verifyTables(from: Db, to: Db, tables: string[]): Promise<VerifyResult> {
  const res: VerifyResult["tables"] = [];
  for (const table of tables) {
    const cols = await columnsOf(from, table);
    const a = await digestTable(from, table, cols); const b = await digestTable(to, table, cols);
    res.push({ table, from: a, to: b, same: a.rows === b.rows && a.digest === b.digest });
  }
  return { ok: res.every((r) => r.same), tables: res };
}
