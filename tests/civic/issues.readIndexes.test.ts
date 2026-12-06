import { beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { issuesDb } from "../../server/civic/core/asyncBridge";
import "../../server/civic/issues/service";
import { READ_INDEXES } from "../../server/civic/issues/readIndexes";

beforeEach(() => { resetDbForTests(); migrate(); });

const names = READ_INDEXES.map((s) => /INDEX IF NOT EXISTS (\w+) ON/.exec(s)![1]);

describe("read indexes of the issues store (S-268) @E2E-378", () => {
  it("the migration creates every index of the list, once, without touching a table", async () => {
    const db = issuesDb();
    const have = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map((r) => r.name);
    for (const n of names) expect(have, n).toContain(n);
    expect(new Set(names).size).toBe(names.length);
    expect(READ_INDEXES.every((s) => /^CREATE INDEX IF NOT EXISTS \w+ ON \w+\([\w, ]+\)$/.test(s))).toBe(true); // expand only: nothing is dropped or renamed
    for (const s of READ_INDEXES) await db.exec(s); // running the statements again changes nothing
  });

  it("an issue's timeline and appeals are found by index (they scanned the whole table before), and the answers are unchanged", async () => {
    const db = issuesDb();
    for (let n = 0; n < 50; n++) {
      await db.run("INSERT INTO issue (id, category, village_lgd, department, status, reporter_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", ["i" + n, "water", "V1", "D", "Reported", "p", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
      await db.run("INSERT INTO issue_event (issue_id, type, status, at) VALUES (?,?,?,?)", ["i" + n, "reported", "Reported", "2026-01-01T00:00:0" + (n % 10) + ".000Z"]);
      await db.run("INSERT INTO issue_appeal (id, issue_id, person_id, status, at) VALUES (?,?,?,?,?)", ["a" + n, "i" + n, "p", "pending", "2026-01-02T00:00:00.000Z"]);
    }
    const plan = async (sql: string, p: string[]) => (await db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, p)).map((r) => r.detail).join(" | ");
    expect(await plan("SELECT type, status, at FROM issue_event WHERE issue_id = ? ORDER BY seq", ["i7"])).toMatch(/INDEX issue_event_issue/);
    expect(await plan("SELECT status, at FROM issue_appeal WHERE issue_id = ? AND status = 'pending' ORDER BY at", ["i7"])).toMatch(/INDEX issue_appeal_issue/);
    expect(await db.all("SELECT type, status FROM issue_event WHERE issue_id = ? ORDER BY seq", ["i7"])).toEqual([{ type: "reported", status: "Reported" }]);
  });
});
