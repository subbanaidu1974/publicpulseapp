import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { IssueMedia } from "../../server/data/repos/issueMedia";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** Issue media references on the data layer (S-251). SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id, owner_id: "own-" + id, kind: "photo" as const, mime: "image/jpeg", bytes: 1234, file: id + ".jpg",
  created_at: "2026-11-29T00:00:00.000Z", retain_until: "2027-05-28T00:00:00.000Z", ...o,
});

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`issue media repository on ${label} @E2E-275`, { timeout: 60_000 }, () => {
    it("an upload is stored unattached, found with its size as a number, and attaches to an issue", async () => {
      const { db, done } = await make();
      try {
        const m = new IssueMedia(db);
        await m.insert(row("m1"));
        const r = (await m.get("m1"))!;
        expect(r).toMatchObject({ id: "m1", owner_id: "own-m1", kind: "photo", mime: "image/jpeg", issue_id: null });
        expect(typeof r.bytes).toBe("number");
        await m.attach("m1", "ISS-1");
        expect((await m.get("m1"))!.issue_id).toBe("ISS-1");
        expect(await m.get("nope")).toBeUndefined();
        await expect(m.insert(row("m1"))).rejects.toMatchObject({ kind: "unique" });
      } finally { await done(); }
    });
    it("expired finds files past retention and old unattached uploads, never fresh or attached ones", async () => {
      const { db, done } = await make();
      try {
        const m = new IssueMedia(db);
        await m.insert(row("old", { retain_until: "2026-01-01T00:00:00.000Z" }));
        await m.insert(row("stale", { created_at: "2026-11-01T00:00:00.000Z" }));
        await m.insert(row("fresh", { created_at: "2026-11-29T00:00:00.000Z" }));
        await m.insert(row("kept", { created_at: "2026-11-01T00:00:00.000Z" }));
        await m.attach("kept", "ISS-2");
        const ids = (await m.expired("2026-11-29T12:00:00.000Z", "2026-11-28T12:00:00.000Z")).map((x) => x.id).sort();
        expect(ids).toEqual(["old", "stale"]);
      } finally { await done(); }
    });
    it("byOwners finds the uploads of several pseudonyms in chunks, and delete removes one", async () => {
      const { db, done } = await make();
      try {
        const m = new IssueMedia(db);
        for (let i = 0; i < 3; i++) await m.insert(row("x" + i));
        const owners = Array.from({ length: 700 }, (_, i) => "pseudo-" + i).concat(["own-x0", "own-x2"]);
        expect((await m.byOwners(owners)).map((x) => x.id).sort()).toEqual(["x0", "x2"]);
        await m.delete("x0");
        expect(await m.get("x0")).toBeUndefined();
        expect(await m.get("x1")).toBeDefined();
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => x.tbl_name === "issue_media");
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_im_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
