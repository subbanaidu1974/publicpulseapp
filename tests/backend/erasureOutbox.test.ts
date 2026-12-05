import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { drainErasureOutboxAsync, getKeys, pendingErasureCountAsync, registerStoreErasureHook, registerStoreErasureHookAsync } from "../../server/civic/core";
import { MysqlDb, migrate, parseMysqlUrl } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { CoreStore } from "../../server/data/repos/core";
import { auditMigrations } from "../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../server/data/schema/identity";

/** S-250: the erasure outbox worked entirely on MySQL 8.4: identity outbox, another store's hook, and audit redaction, each in its own schema. */
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  const c = parseMysqlUrl(URL_);
  const server = { host: c.host, port: c.port, user: c.user, password: c.password };
  let fail = false;
  registerStoreErasureHook("issues", "zz.mysql", () => undefined);
  registerStoreErasureHookAsync("issues", "zz.mysql", async (subjects, db) => {
    for (const s of subjects) await db.run("DELETE FROM zz_erase WHERE name = ?", [s]);
    if (fail) throw new Error("boom");
  });

  describe("erasure outbox on MySQL (S-250) @E2E-305", { timeout: 120_000 }, () => {
    it("unlinks in the other schema, redacts the audit schema and drops the row; a failure keeps everything; a hook without a twin is refused", async () => {
      const tag = crypto.randomBytes(5).toString("hex");
      const admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 1 });
      const names = ["id", "iss", "aud"].map((s) => `pp_dev1_er${s}_${tag}`);
      const dbs: MysqlDb[] = [];
      try {
        for (const n of names) { await admin.run(`CREATE DATABASE ${n} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); dbs.push(new MysqlDb({ ...server, database: n, poolSize: 3 })); }
        const [identity, issues, auditDatabase] = dbs;
        await migrate(identity, identityMysqlMigrations(), { lockName: names[0] });
        await migrate(auditDatabase, auditMigrations(), { lockName: names[2] });
        await issues.exec("CREATE TABLE zz_erase (name VARCHAR(40) PRIMARY KEY); INSERT INTO zz_erase VALUES ('mine'), ('other');");
        const log = new AuditStore(auditDatabase, getKeys());
        await log.append("p1", "t.x", "person:p1");
        await new CoreStore(identity).enqueueErasure("e1", "p1", JSON.stringify(["mine"]), "2026-12-05T10:00:00.000Z");
        const opts = { db: identity, storeDb: () => issues, redactAudit: (id: string) => log.redactFor(id) };
        const left = async () => (await issues.all<{ name: string }>("SELECT name FROM zz_erase ORDER BY name")).map((r) => r.name);

        fail = true;
        expect(await drainErasureOutboxAsync(undefined, opts)).toMatchObject({ done: 0, failed: 1, auditRedacted: 0 });
        expect(await left()).toEqual(["mine", "other"]);
        expect(await identity.get("SELECT attempts, last_error FROM erasure_outbox")).toEqual({ attempts: 1, last_error: "boom" });
        fail = false;
        expect(await drainErasureOutboxAsync(undefined, opts)).toMatchObject({ done: 1, failed: 0, auditRedacted: 1 });
        expect(await left()).toEqual(["other"]);
        expect(await pendingErasureCountAsync(identity)).toBe(0);
        expect(await log.verify()).toEqual({ ok: true, checked: 2 });

        // A hook with no async twin would write the SQLite store instead of this one: the row must stay.
        registerStoreErasureHook("issues", "zz.sync_only", () => { throw new Error("must not run"); });
        await new CoreStore(identity).enqueueErasure("e2", "p2", "[]", "2026-12-05T10:00:01.000Z");
        expect(await drainErasureOutboxAsync(undefined, opts)).toMatchObject({ done: 0, failed: 1 });
        expect((await identity.get<{ last_error: string }>("SELECT last_error FROM erasure_outbox"))!.last_error).toContain("has no async twin");
      } finally {
        for (const d of dbs) await d.close();
        for (const n of names) await admin.run(`DROP DATABASE IF EXISTS ${n}`);
        await admin.close();
      }
    });
  });
} else {
  describe("erasure outbox on MySQL (S-250)", () => { it.skip("skipped: set MYSQL_TEST_URL", () => undefined); });
}
