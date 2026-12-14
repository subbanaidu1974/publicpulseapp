import { beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { issuesDb } from "../../server/civic/core/asyncBridge";
import "../../server/civic/issues/service";
import { listIssues } from "../../server/civic/issues/public";

beforeEach(() => { resetDbForTests(); migrate(); });

describe("the public list reads only what a page needs (S-274) @E2E-359", () => {
  it("pages through every visible issue once, newest first, also when the last page is exactly full", async () => {
    for (let n = 0; n < 12; n++) {
      await issuesDb().run("INSERT INTO issue (id, category, village_lgd, department, status, moderation, reporter_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ["i" + String(n).padStart(2, "0"), "water", "V1", "D", "Reported", n === 5 ? "held" : "ok", "p", `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`, "2026-01-01T00:00:00.000Z"]);
    }
    const want = Array.from({ length: 12 }, (_x, n) => 11 - n).filter((n) => n !== 5).map((n) => "i" + String(n).padStart(2, "0"));
    for (const limit of [1, 4, 11, 50]) {
      const got: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listIssues>> = await listIssues({ limit, ...(cursor ? { cursor } : {}) });
        expect(page.items.length).toBeLessThanOrEqual(limit);
        got.push(...page.items.map((i) => i.id));
        expect(page.has_more).toBe(got.length < want.length);
        cursor = page.next_cursor;
      } while (cursor);
      expect(got, `limit ${limit}`).toEqual(want);
    }
  });
});
