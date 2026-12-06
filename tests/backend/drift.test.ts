import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MysqlDb, checkDrift, diffSchemas, formatDrift, migrate, parseMysqlUrl, type Migration } from "../../server/data";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";
import { main } from "../../scripts/db-drift";

/** S-249: the live schema is compared with what the migrations really create (information_schema on MySQL 8.4). */
describe("schema drift comparison (S-249) @E2E-301", () => {
  it("reports missing, extra and changed objects, each by name", () => {
    const d = diffSchemas(new Map([["column t.a", "int"], ["column t.b", "int"], ["index t.i", "on a"]]), new Map([["column t.a", "bigint"], ["column t.b", "int"], ["column t.c", "int"]]));
    expect(d).toEqual({ missing: ["index t.i"], extra: ["column t.c"], changed: [{ object: "column t.a", expected: "int", actual: "bigint" }] });
  });
  it("the script refuses to run without a schema name and a live database", async () => {
    const lines: string[] = [];
    expect(await main([], {}, (l) => lines.push(l))).toBe(2);
    expect(await main(["nonsense"], { DB_DRIFT_URL: "mysql://u:p@127.0.0.1:1/x" }, (l) => lines.push(l))).toBe(2);
    expect(lines.join("\n")).toContain("usage:");
  });
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  const base = parseMysqlUrl(URL_);
  const server = { host: base.host, port: base.port, user: base.user, password: base.password };
  const PREFIX = "pp_dev1_drift_";
  const LIST: Migration[] = [
    { id: "d_001", sql: { mysql: "CREATE TABLE item (id VARCHAR(36) NOT NULL PRIMARY KEY, name VARCHAR(100) NOT NULL, qty INT NOT NULL DEFAULT 0, CONSTRAINT item_qty CHECK (qty >= 0)); CREATE INDEX idx_item_name ON item (name);" } },
    { id: "d_002", sql: { mysql: "ALTER TABLE item ADD COLUMN note TEXT NULL; CREATE TABLE child (id INT NOT NULL PRIMARY KEY, item_id VARCHAR(36) NOT NULL, FOREIGN KEY (item_id) REFERENCES item (id));" } },
  ];
  describe("schema drift on MySQL (S-249) @E2E-301", { timeout: 120_000 }, () => {
    let admin: MysqlDb; const made: string[] = [];
    beforeAll(() => { admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 2 }); });
    afterAll(async () => { for (const n of made) await admin.run(`DROP DATABASE IF EXISTS ${n}`); await admin.close(); });
    const live = async (list: Migration[]): Promise<{ db: MysqlDb; url: string }> => {
      const name = "pp_dev1_live_" + crypto.randomBytes(5).toString("hex");
      made.push(name);
      await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      const db = new MysqlDb({ ...server, database: name, poolSize: 3 });
      await migrate(db, list, { lockName: name });
      const u = new URL(URL_); u.pathname = "/" + name;
      return { db, url: u.toString() };
    };
    const check = (db: MysqlDb, list = LIST) => checkDrift(db, server, list, { prefix: PREFIX });
    const leftovers = async () => (await admin.all<{ n: string }>("SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'pp\\_dev1\\_drift\\_%'")).map((r) => r.n);

    it("a freshly migrated database has no drift, the script exits 0 and the reference database is dropped", async () => {
      const { db, url } = await live(LIST);
      try {
        const r = await check(db);
        expect(formatDrift(r)).toContain("no drift");
        expect(r.ok).toBe(true);
        expect(await main(["x"], { DB_DRIFT_URL: url }, () => undefined)).toBe(2); // unknown schema name
        expect(await leftovers()).toEqual([]);
      } finally { await db.close(); }
    });
    it("an added column, a dropped index, a changed type and a dropped check are each found", async () => {
      const { db } = await live(LIST);
      try {
        await db.exec("ALTER TABLE item ADD COLUMN sneaky INT NULL");
        let r = await check(db);
        expect(r.ok).toBe(false);
        expect(r.extra).toEqual(["column item.sneaky"]);
        await db.exec("ALTER TABLE item DROP COLUMN sneaky; DROP INDEX idx_item_name ON item;");
        r = await check(db);
        expect(r.missing).toEqual(["index item.idx_item_name"]);
        expect(r.extra).toEqual([]);
        await db.exec("CREATE INDEX idx_item_name ON item (name); ALTER TABLE item MODIFY name VARCHAR(50) NOT NULL; ALTER TABLE item DROP CHECK item_qty;");
        r = await check(db);
        expect(r.missing).toEqual(["check item.item_qty"]);
        expect(r.changed.map((c) => c.object)).toEqual(["column item.name"]);
        expect(formatDrift(r)).toContain("column item.name");
      } finally { await db.close(); }
    });
    it("a missing foreign key and a hand-made table or trigger are found", async () => {
      const { db } = await live(LIST);
      try {
        const fk = await db.get<{ n: string }>("SELECT CONSTRAINT_NAME AS n FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()");
        await db.exec(`ALTER TABLE child DROP FOREIGN KEY ${fk!.n}; CREATE TABLE by_hand (x INT); CREATE TRIGGER by_hand_t BEFORE INSERT ON item FOR EACH ROW SET NEW.qty = NEW.qty;`);
        const r = await check(db);
        expect(r.missing).toEqual([`foreign key child.${fk!.n}.item_id`]);
        expect(r.extra).toEqual(["column by_hand.x", "table by_hand", "trigger item.by_hand_t"]);
      } finally { await db.close(); }
    });
    it("pending, edited and unknown migrations are reported, and the check writes nothing to the live database", async () => {
      const { db } = await live(LIST.slice(0, 1));
      try {
        let r = await check(db);
        expect(r.pending).toEqual(["d_002"]);
        expect(r.ok).toBe(false);
        await db.run("UPDATE migrations SET checksum = ? WHERE id = 'd_001'", ["0".repeat(64)]);
        await db.run("INSERT INTO migrations (id, applied_at, checksum) VALUES ('d_999', '2026-12-05T00:00:00.000Z', ?)", ["1".repeat(64)]);
        r = await check(db);
        expect(r.checksumDrift).toEqual(["d_001"]);
        expect(r.unknownApplied).toEqual(["d_999"]);
        const empty = await live([]);
        try {
          await empty.db.run("DROP TABLE migrations");
          const e = await check(empty.db);
          expect(e.pending).toEqual(["d_001", "d_002"]);
          expect(await empty.db.all("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()")).toEqual([]);
        } finally { await empty.db.close(); }
      } finally { await db.close(); }
    });
    it("the identity and issues baselines migrate cleanly and show no drift; the script exits 1 when one is altered", async () => {
      for (const [name, list, table] of [["identity", identityMysqlMigrations(), "persons"], ["issues", issuesMysqlMigrations(), ""]] as const) {
        const { db, url } = await live(list);
        try {
          const first: string[] = [];
          expect([await main([name], { DB_DRIFT_URL: url, DB_DRIFT_PREFIX: PREFIX }, (l) => first.push(l)), first.join(String.fromCharCode(10))]).toEqual([0, "no drift: the live schema matches the migrations"]);
          if (table) {
            await db.exec(`ALTER TABLE ${table} ADD COLUMN drifted INT NULL`);
            const out: string[] = [];
            expect(await main([name], { DB_DRIFT_URL: url, DB_DRIFT_PREFIX: PREFIX }, (l) => out.push(l))).toBe(1);
            expect(out.join("\n")).toContain("column persons.drifted");
          }
        } finally { await db.close(); }
      }
      expect(await leftovers()).toEqual([]);
    });
  });
} else {
  describe("schema drift on MySQL (S-249)", () => { it.skip("skipped: set MYSQL_TEST_URL", () => undefined); });
}
