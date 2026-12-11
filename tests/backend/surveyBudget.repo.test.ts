import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { consumeBudget } from "../../server/civic/surveys/budget";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { SurveyBudgetStore } from "../../server/data/repos/surveyBudget";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/** The query budget of published survey figures on the data layer (S-252): the limits hold at their edges, also under simultaneous requests. */
const NOW = new Date("2026-12-01T10:00:00.000Z");

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`survey query budget on ${label} @E2E-343`, { timeout: 120_000 }, () => {
    let h: Handle;
    beforeEach(async () => { resetDbForTests(); migrate(); h = await make(); setSurveyDb(h.db); }, 60_000);
    afterEach(async () => { setSurveyDb(null); await h.done(); }, 60_000);
    const global = () => new SurveyBudgetStore(h.db).used("2026-12-01", "s1", "global");

    it("simultaneous queries of one caller stop exactly at the caller limit, and refused ones are not counted", async () => {
      const r = await Promise.all(Array.from({ length: 12 }, () => consumeBudget("s1", { ip: "10.0.0.1" }, NOW, { perCaller: 5, global: 100 })));
      expect(r.filter((x) => x.ok)).toHaveLength(5);
      expect(r.filter((x) => !x.ok)).toEqual(Array.from({ length: 7 }, () => ({ ok: false, scope: "caller", retryAfterSec: 14 * 3600 })));
      expect(r.flatMap((x) => (x.ok ? [x.remaining] : [])).sort()).toEqual([0, 1, 2, 3, 4]);
      expect(await global()).toBe(5);
    });
    it("simultaneous queries of different callers stop exactly at the global limit", async () => {
      const r = await Promise.all(Array.from({ length: 14 }, (_, i) => consumeBudget("s1", { ip: "10.0.0." + i, personId: "p" + i }, NOW, { perCaller: 5, global: 6 })));
      expect(r.filter((x) => x.ok)).toHaveLength(6);
      expect(r.filter((x) => !x.ok).map((x) => (x as { scope: string }).scope)).toEqual(Array.from({ length: 8 }, () => "global"));
      expect(await global()).toBe(6);
    });
    it("counts per survey and per day, holds no address or person id, and drops old days", async () => {
      const limits = { perCaller: 1, global: 100 };
      expect((await consumeBudget("s1", { ip: "10.0.0.1", personId: "person-1" }, NOW, limits)).ok).toBe(true);
      expect((await consumeBudget("s1", { ip: "10.0.0.9", personId: "person-1" }, NOW, limits)).ok).toBe(false); // the person bucket
      expect((await consumeBudget("s2", { ip: "10.0.0.1" }, NOW, limits)).ok).toBe(true);
      expect(JSON.stringify(await h.db.all("SELECT bucket FROM survey_query_budget"))).not.toMatch(/10\.0\.0|person-1/);
      expect((await consumeBudget("s1", { ip: "10.0.0.1" }, new Date(NOW.getTime() + 5 * 86_400_000), limits)).ok).toBe(true);
      expect(await h.db.all("SELECT day FROM survey_query_budget WHERE day = '2026-12-01'")).toEqual([]);
    });
  });
}
suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
