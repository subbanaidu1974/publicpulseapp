import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { IssueCore, type NewIssue } from "../../server/data/repos/issueCore";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** The issue core (issue row, me-too, events, neighbour sample, appeals, moderation, rebuttals) on the data layer (S-251). SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const T = "2026-11-29T10:00:00.000Z";
const issue = (id: string, o: Partial<NewIssue> = {}): NewIssue => ({
  id, category: "water", desc_en: "Pipe burst", desc_te: null, photo_ref: null, voice_ref: null, lat: 16.5, lon: 81.5, village_lgd: "V1", department: "Water",
  moderation: "ok", moderation_reason: null, reporter_id: "rep-" + id, created_at: T, sla_due: "2026-11-30T10:00:00.000Z", gps_enc: null, gps_exact_until: null, ...o,
});

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`issue core repository on ${label} @E2E-278`, { timeout: 60_000 }, () => {
    it("an issue starts Reported; only workflow columns can change; the row is read back with numbers as numbers", async () => {
      const { db, done } = await make();
      try {
        const s = new IssueCore(db);
        await s.insert(issue("i1"));
        expect(await s.get("i1")).toMatchObject({ id: "i1", status: "Reported", updated_at: T, jurisdiction_lgd: "V1", esc_level: 0, mod_escalated: 0, lat: 16.5, channel: "app" });
        await s.update("i1", { status: "Verified", esc_level: 2, assigned_officer: "off" });
        expect(await s.get("i1")).toMatchObject({ status: "Verified", esc_level: 2, assigned_officer: "off" });
        await expect(s.update("i1", { reporter_id: "x" })).rejects.toThrow(/cannot be changed/);
        expect(await s.get("nope")).toBeUndefined();
        await expect(s.insert(issue("i1"))).rejects.toMatchObject({ kind: "unique" });
      } finally { await done(); }
    });
    it("merge candidates are open, visible, non-assisted issues in the same village and category", async () => {
      const { db, done } = await make();
      try {
        const s = new IssueCore(db);
        await s.insert(issue("a")); await s.insert(issue("b", { moderation: "held" })); await s.insert(issue("c", { category: "roads" })); await s.insert(issue("d", { village_lgd: "V2" }));
        await s.insert(issue("e")); await s.update("e", { status: "Resolved" });
        expect((await s.openCandidates("V1", "water")).map((x) => x.id)).toEqual(["a"]);
      } finally { await done(); }
    });
    it("support counts once per person, supporters are sampled without the reporter, votes only land on sampled people", async () => {
      const { db, done } = await make();
      try {
        const s = new IssueCore(db);
        await s.insert(issue("i1"));
        expect(await s.addMeToo("i1", "rep-i1", T, 1)).toBe(true);
        expect(await s.addMeToo("i1", "rep-i1", T, 1)).toBe(false);
        for (const p of ["p1", "p2", "p3"]) await s.addMeToo("i1", p, T, 0);
        expect(await s.support("i1")).toBe(4);
        expect(await s.hasMeToo("i1", "p2")).toBe(true);
        expect(await s.hasMeToo("i1", "zz")).toBe(false);
        const pick = await s.randomSupporters("i1", "rep-i1", 2);
        expect(pick).toHaveLength(2);
        expect(pick).not.toContain("rep-i1");
        await s.addSample("i1", "p1"); await s.addSample("i1", "p1");
        expect(await s.vote("i1", "p1", "confirm")).toBe(1);
        expect(await s.vote("i1", "p9", "confirm")).toBe(0);
      } finally { await done(); }
    });
    it("events, appeals, moderation decisions and rebuttals are recorded; a decision closes the pending appeal", async () => {
      const { db, done } = await make();
      try {
        const s = new IssueCore(db);
        await s.insert(issue("i1"));
        await s.addEvent("i1", "reported", { status: "Reported", village_lgd: "V1", category: "water", department: "Water" }, T);
        await s.addEvent("i1", "taken_down", null, T);
        const ev = await db.all<{ type: string; status: string | null }>("SELECT type, status FROM issue_event WHERE issue_id = ? ORDER BY seq", ["i1"]);
        expect(ev).toEqual([{ type: "reported", status: "Reported" }, { type: "taken_down", status: null }]);
        expect(await s.pendingAppeal("i1")).toBeUndefined();
        await s.insertAppeal({ id: "ap1", issue_id: "i1", person_id: "rep-i1", reason: "why", at: T });
        expect(await s.pendingAppeal("i1")).toEqual({ id: "ap1" });
        await s.recordModeration({ id: "m1", issue_id: "i1", actor_id: "act", decision: "approve", note: null, reasons: null, at: T });
        await s.closeAppeals("i1", "release", T);
        expect(await s.pendingAppeal("i1")).toBeUndefined();
        expect(await db.get("SELECT status FROM issue_appeal WHERE id = ?", ["ap1"])).toEqual({ status: "release" });
        await s.insertRebuttal({ id: "r1", issue_id: "i1", officer_tag: "off", text: "on it", at: T, author_id: "act" });
        expect(await db.get("SELECT text FROM officer_rebuttal WHERE id = ?", ["r1"])).toEqual({ text: "on it" });
      } finally { await done(); }
    });
    it("a locked read inside a transaction serialises two workflow steps on the same issue", async () => {
      const { db, done } = await make();
      try {
        const s = new IssueCore(db);
        await s.insert(issue("i1"));
        const step = (to: string) => db.tx(async (tx) => {
          const c = new IssueCore(tx);
          const i = (await c.get("i1", true))!;
          if (i.status !== "Reported") return false;
          await c.update("i1", { status: to });
          return true;
        });
        const r = await Promise.all([step("Verified"), step("Assigned")]);
        expect(r.filter(Boolean)).toHaveLength(1);
      } finally { await done(); }
    });
  });
}

const TABLES = new Set(["issue", "issue_me_too", "issue_event", "issue_sample", "issue_appeal", "moderation_action", "officer_rebuttal"]);
suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => TABLES.has(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_ic_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
