import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { audit, auditAsync, auditPublicEntriesAsync, auditWriterActive, getKeys, useAuditWriter, getStore, migrate as migrateCivic, redactAuditFor, resetDbForTests, verifyAuditChain } from "../../server/civic/core";
import { MysqlDb, SqliteDb, auditGrants, copyTables, migrate, parseMysqlUrl, DbError, type Db } from "../../server/data";
import { AuditStore, blockActionCounts, type AuditLogRow } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";

/** S-253: the audit chain on the data layer. SQLite always; MySQL 8.4 (including real least-privilege users) when MYSQL_TEST_URL is set. */
const TABLES = ["audit_log", "audit_anchors"];
const URL_ = process.env.MYSQL_TEST_URL;
const server = () => { const c = parseMysqlUrl(URL_!); return { host: c.host, port: c.port, user: c.user, password: c.password }; };
const rows = (db: Db) => db.all<AuditLogRow>("SELECT * FROM audit_log ORDER BY seq").then((r) => r.map((x) => ({ ...x, seq: Number(x.seq), redacted: Number(x.redacted) })));

interface Made { db: Db; second: () => Db; done: () => Promise<void> }
const makeSqlite = async (): Promise<Made> => {
  const db = SqliteDb.open(":memory:");
  await migrate(db, auditMigrations());
  return { db, second: () => db, done: () => db.close() };
};
const makeMysql = async (): Promise<Made> => {
  const name = "pp_dev1_aud_" + crypto.randomBytes(5).toString("hex");
  const admin = new MysqlDb({ ...server(), database: "information_schema", poolSize: 1 });
  await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const db = new MysqlDb({ ...server(), database: name, poolSize: 4 });
  const extra: MysqlDb[] = [];
  await migrate(db, auditMigrations(), { lockName: name });
  return {
    db,
    second: () => { const d = new MysqlDb({ ...server(), database: name, poolSize: 4 }); extra.push(d); return d; },
    done: async () => { for (const d of extra) await d.close(); await db.close(); await admin.run(`DROP DATABASE ${name}`); await admin.close(); },
  };
};

afterEach(() => { vi.useRealTimers(); resetDbForTests(); });

function suite(label: string, make: () => Promise<Made>): void {
  describe(`audit store on ${label} (S-253) @E2E-303`, { timeout: 120_000 }, () => {
    const legacy = () => { resetDbForTests(); migrateCivic(); return new SqliteDb(getStore("audit"), false); };

    it("counts block-related actions by name, without actors", async () => {
      const { db, done } = await make();
      try {
        const repo = new AuditStore(db, getKeys());
        for (const action of ["sms.block", "login", "ip.blocked", "sms.block"]) await repo.append("someone", action, "x");
        expect(await blockActionCounts(db)).toEqual([{ action: "ip.blocked", n: 1 }, { action: "sms.block", n: 2 }]);
      } finally { await done(); }
    });

    it("writes the same bytes as the synchronous writer for the same input and time", async () => {
      const { db, done } = await make();
      try {
        const old = legacy();
        const repo = new AuditStore(db, getKeys());
        vi.useFakeTimers({ toFake: ["Date"] });
        const entries: [string, string, string, Record<string, unknown> | undefined][] = [
          ["p1", "session.create", "session:s1", { label: "Chrome తెలుగు", n: 1 }],
          ["p2", "consent.record", "consent:c1", { version: "2", purpose: "signup", phone: "+91 98480 22338" }],
          ["system", "job.run", "job:x", undefined],
        ];
        let i = 0;
        for (const e of entries) {
          const at = new Date(Date.UTC(2026, 11, 5, 10, 0, i++));
          vi.setSystemTime(at); audit(...e);
          vi.useRealTimers();
          await new AuditStore(db, getKeys(), () => at).append(...e);
          vi.useFakeTimers({ toFake: ["Date"] });
        }
        vi.useRealTimers();
        const a = await rows(old), b = await rows(db);
        expect(b).toEqual(a);
        expect(b[1].meta).not.toContain("98480");
        expect(await repo.verify()).toEqual({ ok: true, checked: 3 });
      } finally { await done(); }
    });

    it("a chain made by the synchronous code verifies through the repository after a copy, and the continued chain verifies back in the synchronous code", async () => {
      const { db, done } = await make();
      try {
        const old = legacy();
        for (let i = 0; i < 5; i++) audit("p1", "thing.do", "thing:" + i, { i });
        audit("p2", "thing.do", "person:p2", { i: 9 });
        expect(redactAuditFor("p2")).toBe(1);
        const publicOld = await auditPublicEntriesAsync(1, 500, old);
        // Spelled out from the raw rows, so the view is checked against the log and not only against itself on the other engine.
        expect(publicOld).toEqual({ next_from: null, entries: (await rows(old)).map((r) => ({ seq: r.seq, hour: r.ts.slice(0, 13) + ":00:00Z", class: r.action.startsWith("audit.") ? "audit" : "thing", prev_hash: r.prev_hash, hash: r.hash })) });
        await copyTables(old, db, TABLES);
        const repo = new AuditStore(db, getKeys());
        // Before the head is adopted the log and the head disagree: verification says so and an append is refused.
        expect((await repo.verify()).reason).toContain("audit_head");
        await expect(repo.append("p9", "x.y", "z")).rejects.toMatchObject({ kind: "unique" });
        expect((await repo.adoptHead()).seq).toBe(7);
        expect(await repo.verify()).toEqual({ ok: true, checked: 7 });
        expect(await repo.publicEntries(1, 500)).toEqual(publicOld);
        await repo.append("p3", "thing.do", "thing:after", { after: true });
        expect(await repo.redactFor("p1")).toBe(5);
        expect(await repo.verify()).toEqual({ ok: true, checked: 9 });
        // Reverse direction: the repository's log, moved into an empty synchronous store, verifies with the legacy verifier.
        const fresh = legacy();
        await copyTables(db, fresh, TABLES);
        expect(verifyAuditChain()).toEqual({ ok: true, checked: 9 });
        audit("p4", "thing.do", "thing:last");
        expect(verifyAuditChain()).toEqual({ ok: true, checked: 10 });
      } finally { await done(); }
    });

    it("fifty concurrent appends, from two handles, give a gap-free chain that verifies", async () => {
      const { db, second, done } = await make();
      try {
        const a = new AuditStore(db, getKeys()), b = new AuditStore(second(), getKeys());
        const out = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).append("p" + i, "load.append", "o:" + i, { i })));
        expect(out.map((o) => o.seq).sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
        expect(await a.verify()).toEqual({ ok: true, checked: 50 });
        expect(await a.head()).toMatchObject({ seq: 50, count: 50 });
      } finally { await done(); }
    });

    it("redaction takes only exact references, also with LIKE wildcards in the id, and is itself recorded", async () => {
      const { db, done } = await make();
      try {
        const repo = new AuditStore(db, getKeys());
        await repo.append("a_b", "t.one", "x");
        await repo.append("axb", "t.two", "person:axb");
        await repo.append("A_B", "t.three", "x");
        await repo.append("sys", "t.four", "person:a_b", { note: "n" });
        await repo.append("sys", "t.five", "person:za_b");
        await repo.append("a%", "t.six", "x");
        expect(await repo.redactFor("a_b")).toBe(2);
        const r = await rows(db);
        expect(r.map((x) => x.redacted)).toEqual([1, 0, 0, 1, 0, 0, 0]);
        expect(r[3]).toMatchObject({ actor: "[redacted]", object: "[redacted]", meta: "{}" });
        expect(JSON.parse(r[6].meta)).toEqual({ reason: "erasure", seqs: [1, 4] });
        expect(await repo.redactFor("a_b")).toBe(0);
        expect(await repo.redactFor("a%")).toBe(1);
        expect(await repo.verify()).toEqual({ ok: true, checked: 8 });
      } finally { await done(); }
    });

    it("finds an edited row, a removed row, a removed tail, a silent redaction and a wrong anchor", async () => {
      const cases: [string, (db: Db) => Promise<unknown>, string][] = [
        ["edit", (db) => db.run("UPDATE audit_log SET object = 'other' WHERE seq = 2"), "edited"],
        ["hash", (db) => db.run("UPDATE audit_log SET ts = '2020-01-01T00:00:00.000Z' WHERE seq = 2"), "row hash mismatch"],
        ["middle", (db) => db.run("DELETE FROM audit_log WHERE seq = 2"), "sequence gap"],
        ["tail", (db) => db.run("DELETE FROM audit_log WHERE seq = 3"), "audit_head"],
        ["silent", (db) => db.run("UPDATE audit_log SET actor = '[redacted]', redacted = 1 WHERE seq = 1"), "without an audit.redact record"],
      ];
      for (const [name, damage, reason] of cases) {
        const { db, done } = await make();
        try {
          const repo = new AuditStore(db, getKeys());
          for (let i = 0; i < 3; i++) await repo.append("p", "t.x", "o:" + i);
          await damage(db);
          const v = await repo.verify();
          expect(v.ok, name).toBe(false);
          expect(v.reason, name).toContain(reason);
          if (name === "tail") await expect(repo.adoptHead()).rejects.toThrow("rows are missing");
          if (name === "edit") await expect(repo.adoptHead()).rejects.toThrow("does not verify");
        } finally { await done(); }
      }
      const { db, done } = await make();
      try {
        const repo = new AuditStore(db, getKeys());
        const one = await repo.append("p", "t.x", "o");
        expect((await repo.verify([{ ...one, ts: "t" }])).ok).toBe(true);
        expect(await repo.verify([{ seq: 1, hash: "f".repeat(64), ts: "t" }])).toMatchObject({ ok: false, anchorMismatch: 1 });
      } finally { await done(); }
    });

    it("keeps the anchor ledger: pending until acknowledged, an acknowledged anchor is checked by verify", async () => {
      const { db, done } = await make();
      try {
        const repo = new AuditStore(db, getKeys());
        const one = { ...(await repo.append("p", "t.x", "o")), ts: "2026-12-05T10:00:00.000Z" };
        await repo.addPendingAnchor(one);
        await repo.addPendingAnchor(one); // a repeat changes nothing
        expect(await repo.pendingAnchors()).toEqual([one]);
        await repo.failAnchor(one, "http 500");
        expect(await repo.ackedAnchors()).toEqual([]);
        await repo.ackAnchor(one, "2026-12-05T10:00:01.000Z");
        expect(await repo.pendingAnchors()).toEqual([]);
        expect(await repo.ackedAnchors()).toEqual([one]);
        expect(Number((await db.get<{ a: number }>("SELECT attempts AS a FROM audit_anchors"))!.a)).toBe(2);
        expect((await repo.verify()).ok).toBe(true);
        await db.run("UPDATE audit_anchors SET hash = ?", ["e".repeat(64)]);
        expect(await repo.verify()).toMatchObject({ ok: false, anchorMismatch: 1 });
        expect(await repo.head()).toMatchObject({ seq: 1 });
      } finally { await done(); }
    });

    it("auditAsync: the synchronous writer until the cutover, then the data layer (gap-free under 25 simultaneous callers) and the sync audit() refuses", async () => {
      const { db, done } = await make();
      try {
        const old = legacy();
        await auditAsync("p1", "t.before", "o:1", { n: 1 });
        audit("p1", "t.sync", "o:2");
        expect(verifyAuditChain().ok).toBe(true);
        expect((await rows(old)).map((r) => r.action)).toEqual(["t.before", "t.sync"]);
        expect(auditWriterActive()).toBe(false);

        useAuditWriter(db);
        expect(auditWriterActive()).toBe(true);
        await Promise.all(Array.from({ length: 25 }, (_, i) => auditAsync("p" + i, "t.async", "o:" + i, { i })));
        expect(() => audit("p1", "t.sync", "o:3")).toThrow(/auditAsync/);
        const got = await rows(db);
        expect(got.map((r) => r.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
        expect(await new AuditStore(db, getKeys()).verify()).toEqual({ ok: true, checked: 25 });
        expect((await rows(old)).length).toBe(2); // nothing went to the old store after the switch
        useAuditWriter(null);
        audit("p1", "t.sync", "o:4");
        expect((await rows(old)).length).toBe(3);
      } finally { await done(); }
    });
  });
}

suite("SQLite", makeSqlite);

if (URL_) {
  suite("MySQL 8.4", makeMysql);

  describe("audit database users on MySQL 8.4 (S-253) @E2E-304", { timeout: 120_000 }, () => {
    it("the application user cannot update or delete, the redactor can change only the redaction columns, the verifier only reads", async () => {
      const tag = crypto.randomBytes(4).toString("hex");
      const schema = "pp_dev1_aud_" + tag, otherSchema = "pp_dev1_other_" + tag;
      const users = { app: "pp_dev1_app_" + tag, verifier: "pp_dev1_ver_" + tag, redactor: "pp_dev1_red_" + tag };
      const password = "Pp1!" + crypto.randomBytes(12).toString("hex");
      const admin = new MysqlDb({ ...server(), database: "information_schema", poolSize: 1 });
      const open: MysqlDb[] = [];
      const as = (user: string) => { const d = new MysqlDb({ ...server(), user, password, database: schema, poolSize: 2 }); open.push(d); return d; };
      const refused = async (p: Promise<unknown>) => {
        const e = await p.then(() => null, (x: DbError) => x);
        expect(e, "the statement must be refused").toBeInstanceOf(DbError);
        expect([1044, 1142, 1143], String(e!.message)).toContain(e!.code);
      };
      try {
        await admin.run(`CREATE DATABASE ${schema} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
        await admin.run(`CREATE DATABASE ${otherSchema}`);
        await admin.run(`CREATE TABLE ${otherSchema}.secret (x INT)`);
        const owner = new MysqlDb({ ...server(), database: schema, poolSize: 2 }); open.push(owner);
        await migrate(owner, auditMigrations(), { lockName: schema });
        for (const u of Object.values(users)) await admin.run(`CREATE USER '${u}'@'%' IDENTIFIED BY '${password}'`);
        for (const g of auditGrants(schema, users)) await admin.run(g);

        const app = as(users.app), appStore = new AuditStore(app, getKeys());
        const first = await appStore.append("p1", "t.x", "person:p1", { k: 1 });
        await appStore.append("p2", "t.x", "o:2");
        await appStore.addPendingAnchor({ ...first, ts: "2026-12-05T10:00:00.000Z" });
        await appStore.addPendingAnchor({ ...first, ts: "2026-12-05T10:00:00.000Z" });
        await appStore.ackAnchor({ ...first, ts: "" }, "2026-12-05T10:00:01.000Z");
        await refused(app.run("UPDATE audit_log SET actor = 'x' WHERE seq = 1"));
        await refused(app.run("UPDATE audit_log SET redacted = 1 WHERE seq = 1"));
        await refused(app.run("DELETE FROM audit_log WHERE seq = 1"));
        await refused(app.exec("TRUNCATE TABLE audit_log"));
        await refused(app.exec("DROP TABLE audit_log"));
        await refused(app.run("DELETE FROM audit_anchors"));
        await refused(app.run("DELETE FROM audit_head"));
        await refused(app.run(`SELECT * FROM ${otherSchema}.secret`).then(() => undefined));
        await refused(appStore.redactFor("p1"));
        expect(await appStore.verify()).toEqual({ ok: true, checked: 2 }); // the refused redaction left nothing behind

        const redactor = as(users.redactor), red = new AuditStore(redactor, getKeys());
        expect(await red.redactFor("p1")).toBe(1);
        await refused(redactor.run("UPDATE audit_log SET hash = ? WHERE seq = 1", ["0".repeat(64)]));
        await refused(redactor.run("UPDATE audit_log SET ts = 'x' WHERE seq = 1"));
        await refused(redactor.run("DELETE FROM audit_log WHERE seq = 1"));

        const verifier = as(users.verifier), ver = new AuditStore(verifier, getKeys());
        expect(await ver.verify()).toEqual({ ok: true, checked: 3 });
        await refused(ver.append("p", "t.x", "o"));
        await refused(verifier.run("UPDATE audit_head SET seq = 0"));
        expect(await appStore.append("p5", "t.x", "o:5")).toMatchObject({ seq: 4 });
      } finally {
        for (const d of open) await d.close();
        for (const u of Object.values(users)) await admin.run(`DROP USER IF EXISTS '${u}'@'%'`);
        await admin.run(`DROP DATABASE IF EXISTS ${schema}`); await admin.run(`DROP DATABASE IF EXISTS ${otherSchema}`);
        await admin.close();
      }
    });
  });
} else {
  describe("audit store on MySQL (S-253)", () => { it.skip("skipped: set MYSQL_TEST_URL", () => undefined); });
}
