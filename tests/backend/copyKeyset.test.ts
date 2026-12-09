import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { copyTables, MysqlDb, parseMysqlUrl, SqliteDb, verifyTables, type Db, type Param } from "../../server/data";

/**
 * S-256: the copy pages on the primary key instead of with OFFSET. The tables here have composite keys whose text sorts differently under the
 * two engines' collations (upper and lower case, Telugu, trailing characters), plus a table without a key that keeps the OFFSET path.
 */
const URL_ = process.env.MYSQL_TEST_URL;
const BATCH = 7;
const WORDS = ["a", "B", "c", "D", "a_1", "a-1", "A9", "z", "Z0", "తెలుగు", "ఆంధ్ర", "é", "f", "🙂"];
const TABLES = ["pair", "triple", "single", "loose"];

const SQLITE_DDL = `
CREATE TABLE pair (grp TEXT, n INTEGER, v TEXT, PRIMARY KEY (grp, n));
CREATE TABLE triple (a TEXT NOT NULL, b INTEGER NOT NULL, c TEXT NOT NULL, v TEXT, PRIMARY KEY (c, a, b));
CREATE TABLE single (id INTEGER PRIMARY KEY, v TEXT);
CREATE TABLE loose (a TEXT, v TEXT);
`;
const MYSQL_DDL = `
CREATE TABLE pair (grp VARCHAR(32) NOT NULL, n INT NOT NULL, v TEXT, PRIMARY KEY (grp, n));
CREATE TABLE triple (a VARCHAR(32) NOT NULL, b INT NOT NULL, c VARCHAR(32) NOT NULL, v TEXT, PRIMARY KEY (c, a, b));
CREATE TABLE single (id BIGINT PRIMARY KEY, v TEXT);
CREATE TABLE loose (a VARCHAR(32), v TEXT);
`;

/** Rows per table chosen around the batch size: a multiple of it, one more, one less. */
async function seed(db: Db): Promise<void> {
  await db.tx(async (tx) => {
    for (let i = 0; i < BATCH * 8; i++) await tx.run("INSERT INTO pair (grp, n, v) VALUES (?, ?, ?)", [WORDS[i % WORDS.length], Math.floor(i / WORDS.length), "v" + i]);
    for (let i = 0; i < BATCH * 6 + 1; i++) await tx.run("INSERT INTO triple (a, b, c, v) VALUES (?, ?, ?, ?)", [WORDS[i % 5], i, WORDS[i % 3], i % 4 === 0 ? null : "t" + i]);
    for (let i = 1; i < BATCH * 3; i++) await tx.run("INSERT INTO single (id, v) VALUES (?, ?)", [i * 3, "s" + i]);
    for (let i = 0; i < BATCH * 2 + 3; i++) await tx.run("INSERT INTO loose (a, v) VALUES (?, ?)", [WORDS[i % 4], "l" + (i % 6)]);
  });
}
const COUNTS = { pair: BATCH * 8, triple: BATCH * 6 + 1, single: BATCH * 3 - 1, loose: BATCH * 2 + 3 };

/** The same database, remembering every SELECT of rows. */
function spy(db: Db, seen: string[]): Db {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "all") return (sql: string, p?: Param[]) => { seen.push(sql); return target.all(sql, p); };
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
const paged = (seen: string[], table: string) => seen.filter((s) => new RegExp(`FROM \`?${table}\`?[ ]`).test(s) && s.includes(" LIMIT "));

async function expectCopy(from: Db, to: Db): Promise<void> {
  const seen: string[] = [];
  const r = await copyTables(spy(from, seen), to, TABLES, { batch: BATCH });
  expect(Object.fromEntries(r.tables.map((t) => [t.table, t.rows]))).toEqual(COUNTS);
  for (const t of ["pair", "triple", "single"]) {
    expect(paged(seen, t).length).toBeGreaterThan(1);
    expect(paged(seen, t).filter((s) => s.includes("OFFSET"))).toEqual([]);
    expect(paged(seen, t).slice(1).every((s) => s.includes(" WHERE "))).toBe(true);
  }
  expect(paged(seen, "loose").every((s) => s.includes("OFFSET"))).toBe(true);
  const v = await verifyTables(from, to, TABLES);
  expect(v.tables.filter((t) => !t.same)).toEqual([]);
  expect(Object.fromEntries(v.tables.map((t) => [t.table, t.to.rows]))).toEqual(COUNTS);
}

async function lite(): Promise<SqliteDb> { const db = SqliteDb.open(":memory:"); await db.exec(SQLITE_DDL); return db; }

describe("keyset-paged copy on SQLite (S-256) @E2E-430", () => {
  it("copies composite, single and keyless tables across batch boundaries with equal digests", async () => {
    const a = await lite(); const b = await lite();
    try {
      await seed(a);
      await expectCopy(a, b);
      await b.run("UPDATE triple SET v = 'changed' WHERE b = 8");
      expect((await verifyTables(a, b, TABLES)).tables.filter((t) => !t.same).map((t) => t.table)).toEqual(["triple"]);
    } finally { await a.close(); await b.close(); }
  });

  it("reads the next batch through the key index, without sorting", async () => {
    const a = await lite();
    try {
      const plan = (await a.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM triple WHERE (c, a, b) > ('a', 'b', 1) ORDER BY c, a, b LIMIT 7")).map((r) => r.detail).join(" | ");
      expect(plan).toMatch(/SEARCH triple USING INDEX/);
      expect(plan).not.toMatch(/TEMP B-TREE/);
    } finally { await a.close(); }
  });

  it("keeps every row of a table that has a NULL in its primary key", async () => {
    const a = await lite(); const b = await lite();
    try {
      for (let i = 0; i < BATCH * 2; i++) await a.run("INSERT INTO pair (grp, n, v) VALUES (?, ?, 'x')", [i < BATCH + 2 ? null : "g", i]);
      const seen: string[] = [];
      expect((await copyTables(spy(a, seen), b, ["pair"], { batch: BATCH })).rows).toBe(BATCH * 2);
      expect(paged(seen, "pair").every((s) => s.includes("OFFSET"))).toBe(true);
      expect((await verifyTables(a, b, ["pair"])).ok).toBe(true);
    } finally { await a.close(); await b.close(); }
  });
});

describe.skipIf(!URL_)("keyset-paged copy with MySQL 8.4 (S-256) @E2E-431", () => {
  const names: string[] = [];
  const open: MysqlDb[] = [];
  let root: mysql.Connection;
  const make = async (collation: string): Promise<MysqlDb> => {
    const name = "pp_w4_ks_" + crypto.randomBytes(5).toString("hex");
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE ${collation}`);
    names.push(name);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_!, name), poolSize: 2 });
    open.push(db);
    await db.exec(MYSQL_DDL);
    return db;
  };
  beforeAll(async () => { const u = parseMysqlUrl(URL_!); root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password }); });
  afterAll(async () => {
    for (const d of open) await d.close().catch(() => undefined);
    for (const n of names) await root.query(`DROP DATABASE IF EXISTS ${n}`);
    await root?.end();
  });

  it("copies SQLite to MySQL and walks both sides completely although their text order differs", async () => {
    const a = await lite(); const b = await make("utf8mb4_bin");
    try { await seed(a); await expectCopy(a, b); } finally { await a.close(); }
  });

  it("pages a MySQL source on its composite keys, also under a case-insensitive collation", async () => {
    // under 0900_ai_ci "a" and "A9" sort together and upper case does not come first, unlike in SQLite
    const a = await make("utf8mb4_0900_ai_ci"); const b = await make("utf8mb4_0900_ai_ci");
    await seed(a);
    await expectCopy(a, b);
  });
});
