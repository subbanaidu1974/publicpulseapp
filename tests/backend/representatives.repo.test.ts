import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { RepresentativesStore, type NewReply } from "../../server/data/repos/representatives";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** First module of the issues store on the data layer (S-251): representative replies and grievance links. SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const at = (n: number): string => `2026-11-28T10:${String(n).padStart(2, "0")}:00.000Z`;
const reply = (id: string, version: number, o: Partial<NewReply> = {}): NewReply => ({ id, issue_id: "i1", version, author_id: "auth-1", constituency: "AC-12", body: "రహదారి మరమ్మతు చేయిస్తాము 🙂 " + version, scheme_tags: "[\"a\"]", status: "visible", hold_reasons: "[]", at: at(version), ...o });

async function issue(db: Db, id: string, moderation = "ok"): Promise<void> {
  await db.run("INSERT INTO issue (id, category, desc_en, desc_te, village_lgd, department, status, moderation, reporter_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    [id, "roads", "Broken road", "రోడ్డు పాడైంది", "V1", "Roads", "open", moderation, "r1", at(0), at(0)]);
}

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`representatives repository on ${label} @E2E-273`, { timeout: 60_000 }, () => {
    it("an issue is visible to the module only when moderation is ok, with Telugu text intact", async () => {
      const { db, done } = await make();
      try {
        await issue(db, "i1"); await issue(db, "i2", "held");
        const s = new RepresentativesStore(db);
        expect(await s.publicIssue("i1")).toEqual({ id: "i1", village_lgd: "V1", category: "roads", department: "Roads", desc_en: "Broken road", desc_te: "రోడ్డు పాడైంది" });
        expect(await s.publicIssue("i2")).toBeUndefined();
        expect(await s.publicIssue("nope")).toBeUndefined();
      } finally { await done(); }
    });
    it("a reply is a thread of versions: oldest first, versions are numbers, a second row for the same version is refused", async () => {
      const { db, done } = await make();
      try {
        const s = new RepresentativesStore(db);
        await s.insertReply(reply("r1", 1)); await s.insertReply(reply("r2", 2, { status: "held", hold_reasons: "[\"x\"]" }));
        const rows = await s.replies("i1");
        expect(rows.map((r) => [r.id, r.version, r.status])).toEqual([["r1", 1, "visible"], ["r2", 2, "held"]]);
        expect(typeof rows[0].version).toBe("number");
        expect(rows[0].body).toBe("రహదారి మరమ్మతు చేయిస్తాము 🙂 1");
        await expect(s.insertReply(reply("r3", 2))).rejects.toMatchObject({ kind: "unique" });
        expect(await s.replies("other")).toEqual([]);
        expect((await s.reply("r2"))!.hold_reasons).toBe("[\"x\"]");
        expect(await s.reply("nope")).toBeUndefined();
      } finally { await done(); }
    });
    it("two revisions racing for the same version: exactly one is stored", async () => {
      const { db, done } = await make();
      try {
        const s = new RepresentativesStore(db);
        await s.insertReply(reply("r1", 1));
        const out = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => s.insertReply(reply("race-" + i, 2))));
        expect(out.filter((o) => o.status === "fulfilled").length).toBe(1);
        expect((await s.replies("i1")).map((r) => r.version)).toEqual([1, 2]);
      } finally { await done(); }
    });
    it("moderators see held versions oldest first and a decision records who, what and when", async () => {
      const { db, done } = await make();
      try {
        const s = new RepresentativesStore(db);
        await s.insertReply(reply("r1", 1, { status: "held" })); await s.insertReply(reply("r2", 1, { issue_id: "i2", status: "held", at: at(5) })); await s.insertReply(reply("r3", 1, { issue_id: "i3" }));
        expect((await s.held()).map((r) => r.id)).toEqual(["r1", "r2"]);
        await s.decide("r1", "visible", "ok to post", "mod-1", at(9));
        expect(await s.reply("r1")).toMatchObject({ status: "visible", note: "ok to post", decided_by: "mod-1", decided_at: at(9) });
        expect((await s.held()).map((r) => r.id)).toEqual(["r2"]);
      } finally { await done(); }
    });
    it("a grievance link is kept once per issue and system; a repeat is ignored and the status can move", async () => {
      const { db, done } = await make();
      try {
        const s = new RepresentativesStore(db);
        const l = { id: "g1", issue_id: "i1", system: "mock", reference: "MOCK-0001", status: "received", requested_by: "auth-1", at: at(1) };
        expect(await s.insertLink(l)).toBe(true);
        expect(await s.insertLink({ ...l, id: "g2", reference: "MOCK-0002" })).toBe(false);
        expect(await s.insertLink({ ...l, id: "g3", system: "other" })).toBe(true);
        expect(await s.link("i1", "mock")).toMatchObject({ id: "g1", reference: "MOCK-0001", status: "received", created_at: at(1), updated_at: at(1) });
        await s.setLinkStatus("g1", "closed", at(7));
        expect(await s.link("i1", "mock")).toMatchObject({ status: "closed", updated_at: at(7), created_at: at(1) });
        expect(await s.link("i9", "mock")).toBeUndefined();
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => ["issue", "rep_reply", "grievance_link"].includes(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_rp_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
