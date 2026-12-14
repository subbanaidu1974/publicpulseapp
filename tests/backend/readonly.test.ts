import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteDb, type Db } from "../../server/data";
import { closeReadOnlyForTests, publicReadDb, readOnly, withFallback } from "../../server/data/readonly";

/** The optional read-only database for public reads (S-268). No replica here: the second handle is the SAME database file opened read-only. */
let dir = "";
let primary: Db | null = null;
afterEach(async () => {
  await closeReadOnlyForTests();
  await primary?.close();
  primary = null;
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  dir = "";
});

async function fileDb(): Promise<{ db: Db; file: string }> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ro-"));
  const file = path.join(dir, "a.db");
  const db = (primary = SqliteDb.open(file));
  await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  await db.run("INSERT INTO t (v) VALUES ('one')");
  return { db, file };
}

describe("read-only database for public reads (S-268) @E2E-359", () => {
  it("readOnly answers reads and refuses every write, a second statement and a transaction that writes", async () => {
    const { db } = await fileDb();
    const ro = readOnly(db);
    expect(await ro.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
    expect(await ro.get("with x as (select 1 as n) select n from x")).toEqual({ n: 1 });
    for (const sql of ["INSERT INTO t (v) VALUES ('x')", "UPDATE t SET v = 'x'", "DELETE FROM t", "DROP TABLE t", "SELECT 1; DROP TABLE t"]) {
      await expect(Promise.resolve().then(() => ro.all(sql)), sql).rejects.toThrow(/read-only/);
    }
    await expect(ro.run("DELETE FROM t")).rejects.toThrow(/read-only/);
    await expect(ro.exec("DROP TABLE t")).rejects.toThrow(/read-only/);
    await expect(ro.upsert("t", { id: 1, v: "x" }, ["id"])).rejects.toThrow(/read-only/);
    await expect(ro.tx(async (t) => { await t.run("DELETE FROM t"); })).rejects.toThrow(/read-only/);
    expect(await ro.tx(async (t) => t.all("SELECT v FROM t"))).toEqual([{ v: "one" }]);
    expect(await db.all("SELECT v FROM t")).toEqual([{ v: "one" }]); // nothing changed
  });

  it("without the setting the primary is returned as it is; with it public reads come from the read-only handle", async () => {
    const { db, file } = await fileDb();
    expect(publicReadDb("issues", db, {})).toBe(db);
    expect(publicReadDb("issues", db, { CIVIC_ISSUES_READ_DB_URL: "  " })).toBe(db);
    const env = { CIVIC_ISSUES_READ_DB_URL: "sqlite:" + file };
    const pub = publicReadDb("issues", db, env);
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
    await db.run("INSERT INTO t (v) VALUES ('two')");
    expect((await pub.all("SELECT v FROM t ORDER BY id")).map((r: any) => r.v)).toEqual(["one", "two"]); // the same file, so no lag here; a real replica may lag
    await pub.run("INSERT INTO t (v) VALUES ('three')"); // writes go to the primary
    expect(await db.all("SELECT COUNT(*) AS c FROM t")).toEqual([{ c: 3 }]);
  });

  it("a read-only database that cannot be opened or that fails is logged and the primary answers", async () => {
    const { db } = await fileDb();
    const missing = publicReadDb("issues", db, { CIVIC_ISSUES_READ_DB_URL: "sqlite:" + path.join(dir, "nope.db") });
    expect(await missing.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
    expect(publicReadDb("issues", db, { CIVIC_ISSUES_READ_DB_URL: "ftp://x" })).toBe(db);
    const failures: unknown[] = [];
    const broken = readOnly(db);
    const dead: Db = { ...broken, all: async () => { throw new Error("replica down"); }, get: async () => { throw new Error("replica down"); } };
    const both = withFallback(dead, db, (e) => failures.push(e));
    expect(await both.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
    expect(await both.get("SELECT v FROM t")).toEqual({ v: "one" });
    expect(failures).toHaveLength(2);
  });

  it("a replica that does not answer is given up after the deadline, left alone for a while, and used again once it answers", async () => {
    const { db } = await fileDb();
    let asked = 0, frozen = true;
    const replica: Db = { ...readOnly(db), all: async <T>() => { asked++; if (frozen) return new Promise<T[]>(() => undefined); return [{ v: "replica" }] as T[]; } };
    const failures: unknown[] = [];
    const pub = withFallback(replica, db, (e) => failures.push(e), { timeoutMs: 30, skipMs: 150 });
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "one" }]); // after 30 ms
    expect(String(failures[0])).toMatch(/did not answer in 30 ms/);
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "one" }]); // at once, without asking it
    expect(asked).toBe(1);
    frozen = false;
    await new Promise((r) => setTimeout(r, 200));
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "replica" }]);
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "replica" }]);
    expect(asked).toBe(3);
  });
});
