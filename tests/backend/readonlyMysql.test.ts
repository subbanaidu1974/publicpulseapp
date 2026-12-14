import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MysqlDb, parseMysqlUrl } from "../../server/data";
import { checkReplicasNow, closeReadOnlyForTests, openReadOnly, publicReadDb } from "../../server/data/readonly";

/**
 * The MySQL branch of the optional read-only database (S-268). No replica exists: the "replica" is a second connection to the SAME database on
 * the same server, as a user that has SELECT only. Needs MYSQL_TEST_URL; the database and the user are made here and dropped afterwards.
 */
const URL_ = process.env.MYSQL_TEST_URL;

describe.skipIf(!URL_)("read-only database on MySQL 8.4 (S-268) @E2E-436", { timeout: 60_000 }, () => {
  const tag = crypto.randomBytes(5).toString("hex");
  const name = "pp_w4_ro_" + tag, user = "pp_w4_ro_" + tag, password = crypto.randomBytes(12).toString("hex");
  let admin: MysqlDb, primary: MysqlDb;
  let readerUrl = "", rootUrl = "";
  const values = async () => (await primary.all<{ v: string }>("SELECT v FROM t ORDER BY id")).map((r) => r.v);

  beforeAll(async () => {
    admin = new MysqlDb({ ...parseMysqlUrl(URL_!, "mysql"), poolSize: 1 });
    await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await admin.run(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
    await admin.run(`GRANT SELECT ON ${name}.* TO '${user}'@'%'`);
    primary = new MysqlDb({ ...parseMysqlUrl(URL_!, name), poolSize: 2 });
    await primary.exec("CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL); INSERT INTO t VALUES (1, 'one'); CREATE TABLE read_heartbeat (id INT NOT NULL PRIMARY KEY, at BIGINT NOT NULL)");
    const u = new globalThis.URL(URL_!); u.pathname = "/" + name;
    rootUrl = u.toString();
    u.username = user; u.password = password;
    readerUrl = u.toString();
  });
  afterAll(async () => {
    await closeReadOnlyForTests();
    await primary?.close();
    await admin?.run(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.run(`DROP USER IF EXISTS '${user}'@'%'`);
    await admin?.close();
  });

  it("answers reads and refuses writes in the handle, also when the account could write", async () => {
    const ro = openReadOnly(rootUrl); // an account with every right: the handle itself must refuse
    try {
      expect(ro.engine).toBe("mysql");
      expect(await ro.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
      expect(await ro.get("SELECT v FROM t WHERE id = ?", [1])).toEqual({ v: "one" });
      for (const sql of ["INSERT INTO t VALUES (2, 'x')", "UPDATE t SET v = 'x'", "DELETE FROM t", "DROP TABLE t", "SELECT 1; DROP TABLE t"]) {
        await expect(Promise.resolve().then(() => ro.all(sql)), sql).rejects.toThrow(/read-only/);
      }
      await expect(ro.run("DELETE FROM t")).rejects.toThrow(/read-only/);
      await expect(ro.exec("DROP TABLE t")).rejects.toThrow(/read-only/);
      await expect(ro.upsert("t", { id: 1, v: "x" }, ["id"])).rejects.toThrow(/read-only/);
      await expect(ro.tx(async (t) => { await t.run("DELETE FROM t"); })).rejects.toThrow(/read-only/);
      expect(await ro.tx(async (t) => t.all("SELECT v FROM t"))).toEqual([{ v: "one" }]);
      expect(await values()).toEqual(["one"]);
    } finally { await ro.close(); }
  });

  it("reads as the SELECT-only user, which the server itself does not let write; writes through the public handle go to the primary", async () => {
    const reader = new MysqlDb(parseMysqlUrl(readerUrl));
    try {
      await expect(reader.run("INSERT INTO t VALUES (9, 'x')")).rejects.toThrow(/command denied/);
    } finally { await reader.close(); }
    const pub = publicReadDb("issues", primary, { CIVIC_ISSUES_READ_DB_URL: readerUrl });
    expect(pub).not.toBe(primary);
    await checkReplicasNow(); // the lag check, with the database's own clock
    expect(await primary.get("SELECT COUNT(*) AS c FROM read_heartbeat")).toEqual({ c: 1 });
    expect(await pub.all("SELECT v FROM t")).toEqual([{ v: "one" }]);
    await pub.run("INSERT INTO t VALUES (2, 'two')");
    expect(await values()).toEqual(["one", "two"]);
  });

  it("repeats a read on the primary when the read-only database fails", async () => {
    // a failure that only the replica has: its account may not see this table
    await closeReadOnlyForTests();
    const denied = publicReadDb("issues", primary, { CIVIC_ISSUES_READ_DB_URL: readerUrl });
    await checkReplicasNow();
    await admin.run(`REVOKE SELECT ON ${name}.* FROM '${user}'@'%'`);
    try {
      expect(await denied.all("SELECT v FROM t WHERE id = 1")).toEqual([{ v: "one" }]);
    } finally { await admin.run(`GRANT SELECT ON ${name}.* TO '${user}'@'%'`); }
    // and a server that cannot be reached at all
    const gone = new globalThis.URL(readerUrl); gone.port = "1";
    const unreachable = publicReadDb("issues", primary, { CIVIC_ISSUES_READ_DB_URL: gone.toString() });
    expect(await unreachable.get("SELECT v FROM t WHERE id = 1")).toEqual({ v: "one" });
  });
});
