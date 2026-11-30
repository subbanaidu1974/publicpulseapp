import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { EciBoard } from "../../server/data/repos/eciBoard";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** The election commission officer board on the data layer. SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const T = "2026-11-30T10:00:00.000Z";

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`election commission board repository on ${label} @E2E-279`, { timeout: 60_000 }, () => {
    it("creates the four streams once and never overwrites one that has been changed", async () => {
      const { db, done } = await make();
      try {
        const s = new EciBoard(db);
        await s.ensureStreams(T);
        expect((await s.streams()).map((x) => x.id)).toEqual(["central", "state", "budget", "schedule"]);
        await s.updateStream("state", { owner: "Claude session A", status: "in_progress", progress: 40 }, "2026-11-30T11:00:00.000Z");
        await s.ensureStreams("2026-12-01T00:00:00.000Z");
        expect(await s.stream("state")).toMatchObject({ owner: "Claude session A", status: "in_progress", progress: 40, updated_at: "2026-11-30T11:00:00.000Z" });
        await s.updateStream("state", { owner: null }, T);
        expect((await s.stream("state"))!.owner).toBeNull();
      } finally { await done(); }
    });
    it("the log is newest first, and requirement counts reach their stream as numbers", async () => {
      const { db, done } = await make();
      try {
        const s = new EciBoard(db);
        await s.ensureStreams(T);
        await s.addLog("budget", "actor-a", "first", T); await s.addLog("budget", "actor-a", "second", T);
        expect((await s.log("budget")).map((l) => l.note)).toEqual(["second", "first"]);
        expect(typeof (await s.log("budget"))[0].seq).toBe("number");
        await s.addRequirement({ id: "r1", scope: "central", state: null, title: "A", detail: null, stream_id: "central", created_at: T });
        await s.addRequirement({ id: "r2", scope: "central", state: null, title: "B", detail: "d", stream_id: "central", created_at: T });
        await s.addRequirement({ id: "r3", scope: "state", state: "TG", title: "C", detail: null, stream_id: "state", created_at: T });
        await s.setRequirementStatus("r1", "done", T);
        expect(await s.stream("central")).toMatchObject({ requirements_open: 1, requirements_done: 1 });
        expect(await s.stream("state")).toMatchObject({ requirements_open: 1, requirements_done: 0 });
        expect((await s.requirements("state")).map((r) => r.id)).toEqual(["r3"]);
        expect(await s.requirement("nope")).toBeUndefined();
        await expect(s.addRequirement({ id: "r1", scope: "central", state: null, title: "dup", detail: null, stream_id: "central", created_at: T })).rejects.toMatchObject({ kind: "unique" });
      } finally { await done(); }
    });
    it("budget amounts come back as numbers, large rupee amounts survive, and a missing line is reported", async () => {
      const { db, done } = await make();
      try {
        const s = new EciBoard(db);
        await s.addBudget({ id: "b1", scope: "state", state: "AP", label: "Training", planned_inr: 12_000_000_000, note: null }, T);
        expect(await s.setSpent("b1", 3_500_000_000, "2026-11-30T12:00:00.000Z")).toBe(true);
        expect(await s.setSpent("none", 1, T)).toBe(false);
        const [b] = await s.budget();
        expect(b).toMatchObject({ planned_inr: 12_000_000_000, spent_inr: 3_500_000_000, state: "AP" });
        expect(typeof b.planned_inr).toBe("number");
      } finally { await done(); }
    });
    it("schedule items are in date order and start as proposed", async () => {
      const { db, done } = await make();
      try {
        const s = new EciBoard(db);
        await s.addSchedule({ id: "s2", state: "TG", election: "Assembly", phase: "Counting", on_date: "2099-02-05", source_url: "https://example.invalid/n", created_at: T });
        await s.addSchedule({ id: "s1", state: "AP", election: "Assembly", phase: "Polling", on_date: "2099-02-01", source_url: null, created_at: T });
        expect((await s.schedule()).map((x) => [x.id, x.status])).toEqual([["s1", "proposed"], ["s2", "proposed"]]);
        expect(await s.setScheduleStatus("s2", "announced")).toBe(true);
        expect(await s.setScheduleStatus("zz", "announced")).toBe(false);
        expect((await s.schedule())[1].status).toBe("announced");
      } finally { await done(); }
    });
  });
}

const TABLES = new Set(["eci_stream", "eci_stream_log", "eci_requirement", "eci_budget_line", "eci_schedule_item"]);
suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => TABLES.has(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_eb_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
