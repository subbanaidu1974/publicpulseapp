import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb, migrate, resetDbForTests } from "../../server/civic/core";
import { loadDemoGeo } from "../../server/civic/geo/service";
import { createPerson } from "../../server/civic/identity/service";
import { AssistedRefused, ivrSurveyStep, ivrSurveyStepAsync, listAssistedSurveys, listAssistedSurveysAsync, submitAssistedAsync } from "../../server/civic/surveys/assisted";
import { checkEligibility, checkEligibilityAsync, mandalInScope, mandalInScopeAsync, stateCodeOfUnit, stateCodeOfUnitAsync, villageInScope, villageInScopeAsync } from "../../server/civic/surveys/eligibility";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { flushResponsesAsync, setBatching, stopResponseTimer } from "../../server/civic/surveys/responses";
import { setOpenSurveyList, setSurveySource } from "../../server/civic/surveys/source";
import { SurveyResponseStore } from "../../server/data/repos/surveyResponses";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";
import { mkSurvey } from "../civic/surveys/helpers";

/**
 * Eligibility, the survey source and the assisted (phone) channel on the data layer (S-252). The answers go to the survey store (SQLite
 * or MySQL); who is eligible and the has_responded mark stay on the identity store, reached through its async functions. The asynchronous
 * checks must agree with the synchronous ones for every case the synchronous tests cover.
 */
const T0 = new Date("2026-06-01T10:00:00Z");
const OPEN = { opens_at: "2020-01-01T00:00:00.000Z", closes_at: "2099-01-01T00:00:00.000Z" };
const phoneSurvey = (over = {}) => mkSurvey({
  ...OPEN,
  questions: [
    { id: "q1", kind: "single", max_select: null, options: ["a", "b", "c"], text: { text_en: "Is water supply reliable?", text_te: null, option_labels: [{ id: "a", label_en: "Yes", label_te: null }, { id: "b", label_en: "Sometimes", label_te: null }, { id: "c", label_en: "No", label_te: null }] } },
    { id: "q2", kind: "scale5", max_select: null, options: [], text: { text_en: "How satisfied are you with the roads?", text_te: null, option_labels: [] } },
  ],
  ...over,
});
let seq = 0;
const mk = (flags: string[] = [], village: string | null = "DEMO-V-KLR", tier = "T1", created = "2026-01-01T00:00:00.000Z") => {
  const p = createPerson({ phone: `+9198${String(70100000 + ++seq)}`, pin: "482915", consentVersion: "v1", now: new Date(created) });
  getDb().prepare("UPDATE persons SET tier = ?, residence_unit = ?, flags = ?, created_at = ? WHERE id = ?").run(tier, village, JSON.stringify(flags), created, p.id);
  return p.id;
};

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`eligibility and assisted answers on ${label} @E2E-347`, { timeout: 120_000 }, () => {
    let h: Handle;
    beforeEach(async () => {
      resetDbForTests(); migrate(); loadDemoGeo(); setBatching({ flushMs: 3_600_000, flushItems: 10_000 }); stopResponseTimer();
      h = await make(); setSurveyDb(h.db);
    });
    afterEach(async () => { setSurveyDb(null); stopResponseTimer(); setBatching(null); setSurveySource(null); setOpenSurveyList(null); await h.done(); });
    const use = (...list: ReturnType<typeof phoneSurvey>[]) => { setSurveySource((id) => list.find((s) => s.id === id) ?? null); setOpenSurveyList(() => list.filter((s) => s.status === "open")); };

    it("the async scope checks agree with the synchronous ones", async () => {
      const scopes = [{ state: "AP", units: {} }, { state: "TG", units: {} }, { state: "AP", units: { district: ["D-GNT"] } }, { state: "AP", units: { ac_no: ["999"] } }, { state: "AP", units: { village: ["DEMO-V-BPL"] } }, { state: "AP", units: { constituency: ["DEMO-C-TNL"] } }, { state: "AP", units: { constituency: ["DEMO-C-WGE"] } }];
      for (const sc of scopes) {
        for (const v of ["DEMO-V-KLR", "DEMO-V-HNK", "DEMO-V-BPL", "nope"]) expect(await villageInScopeAsync(v, sc), `${v} ${JSON.stringify(sc)}`).toBe(villageInScope(v, sc));
        for (const m of ["DEMO-M-KLP", "DEMO-D-GNT", "zzz"]) expect(await mandalInScopeAsync(m, sc), `${m} ${JSON.stringify(sc)}`).toBe(mandalInScope(m, sc));
      }
      for (const u of ["DEMO-V-KLR", "DEMO-V-HNK", "nope"]) expect(await stateCodeOfUnitAsync(u)).toBe(stateCodeOfUnit(u));
    });

    it("the async eligibility gives the same verdict, with the same words, as the synchronous one", async () => {
      const s = phoneSurvey();
      const people = [mk(), mk(["voip"]), mk(["recently_reissued"]), mk([], null), mk([], "DEMO-V-HNK"), mk([], "DEMO-V-KLR", "T0"), mk([], "DEMO-V-KLR", "T1", T0.toISOString())];
      for (const id of [...people, "nobody"]) expect(await checkEligibilityAsync(id, s, T0)).toEqual(checkEligibility(id, s, T0));
      expect(await checkEligibilityAsync(people[0], null, T0)).toEqual(checkEligibility(people[0], null, T0));
      expect(await checkEligibilityAsync(people[0], phoneSurvey({ status: "closed" }), T0)).toEqual(checkEligibility(people[0], phoneSurvey({ status: "closed" }), T0));
    });

    it("a person answers an assisted survey once, also when the call is repeated at the same moment", async () => {
      const s = phoneSurvey(); use(s);
      const who = mk();
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => submitAssistedAsync(who, s.id, { q1: "a", q2: 4 }, T0)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(refused.every((r) => r.reason instanceof AssistedRefused && r.reason.code === "already_responded")).toBe(true);
      expect(await new SurveyResponseStore(h.db).pending()).toBe(1);
      expect(await flushResponsesAsync()).toBe(1);
      expect(await new SurveyResponseStore(h.db).counts(s.id)).toEqual({ app: 0, assisted: 1 });
      const row = (await h.db.get<{ channel: string; platform_linkable: number; age_band: string; mandal: string }>("SELECT channel, platform_linkable, age_band, mandal FROM survey_response_assisted"))!;
      expect([row.channel, Number(row.platform_linkable), row.age_band, row.mandal]).toEqual(["assisted", 1, "NA", "DEMO-M-KLP"]);
      expect(getDb().prepare("SELECT ts FROM has_responded WHERE person_id = ?").get(who)).toEqual({ ts: "2026-06-01" }); // a day, never a time of day
    });

    it("the shot is given back when the answer cannot be journalled", async () => {
      const s = phoneSurvey(); use(s);
      const who = mk();
      await h.db.exec("DROP TABLE response_journal;");
      await expect(submitAssistedAsync(who, s.id, { q1: "a", q2: 4 }, T0)).rejects.toBeDefined();
      expect(getDb().prepare("SELECT 1 FROM has_responded WHERE person_id = ?").get(who)).toBeUndefined();
    });

    it("the refusals are the same: wrong channel, outside scope, unknown survey", async () => {
      const political = phoneSurvey({ topic_class: "political" }), plain = phoneSurvey(); use(political, plain);
      await expect(submitAssistedAsync(mk(), political.id, {}, T0)).rejects.toMatchObject({ code: "channel_not_allowed", status: 403 });
      await expect(submitAssistedAsync(mk([], "DEMO-V-HNK"), plain.id, {}, T0)).rejects.toMatchObject({ code: "outside_scope", status: 403 });
      await expect(submitAssistedAsync(mk(), "no-such", {}, T0)).rejects.toMatchObject({ code: "survey_not_found", status: 404 });
    });

    it("the phone driver walks the same turns as the synchronous driver", async () => {
      const s = phoneSurvey(); use(s);
      const a = mk(), b = mk();
      expect((await listAssistedSurveysAsync(a, T0)).map((x) => x.id)).toEqual(listAssistedSurveys(a, T0).map((x) => x.id));
      const first = await ivrSurveyStepAsync(a, "svy", undefined, T0);
      expect(first).toEqual(ivrSurveyStep(b, "svy", undefined, T0));
      const st = (first as { state: string }).state;
      const second = await ivrSurveyStepAsync(a, st, "1", T0);
      expect(second).toMatchObject({ kind: "ask" });
      expect(await ivrSurveyStepAsync(a, (second as { state: string }).state, "4", T0)).toEqual({ kind: "done" });
      expect(await ivrSurveyStepAsync(a, "svy", undefined, T0)).toEqual({ kind: "none" }); // answered: nothing left to ask
      expect(await new SurveyResponseStore(h.db).pending()).toBe(1);
    });
  });
}
suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
