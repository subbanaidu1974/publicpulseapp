import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb, migrate, resetDbForTests } from "../../server/civic/core";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { createPersonAsync } from "../../server/civic/identity/service";
import { AssistedRefused, ivrSurveyStepAsync, listAssistedSurveysAsync, submitAssistedAsync } from "../../server/civic/surveys/assisted";
import { checkEligibilityAsync, isIneligible, mandalInScopeAsync, stateCodeOfUnitAsync, villageInScopeAsync } from "../../server/civic/surveys/eligibility";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { flushResponsesAsync, setBatching, stopResponseTimer } from "../../server/civic/surveys/responses";
import { setOpenSurveyList, setSurveySource } from "../../server/civic/surveys/source";
import { SurveyResponseStore } from "../../server/data/repos/surveyResponses";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";
import { mkSurvey } from "../civic/surveys/helpers";

/**
 * Eligibility, the survey source and the assisted (phone) channel on the data layer (S-252). The answers go to the survey store (SQLite
 * or MySQL); who is eligible and the has_responded mark stay on the identity store, reached through its async functions. The asynchronous
 * checks give the answers the former synchronous ones gave, which are written out below.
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
const mk = async (flags: string[] = [], village: string | null = "DEMO-V-KLR", tier = "T1", created = "2026-01-01T00:00:00.000Z") => {
  const p = await createPersonAsync({ phone: `+9198${String(70100000 + ++seq)}`, pin: "482915", consentVersion: "v1", now: new Date(created) });
  getDb().prepare("UPDATE persons SET tier = ?, residence_unit = ?, flags = ?, created_at = ? WHERE id = ?").run(tier, village, JSON.stringify(flags), created, p.id);
  return p.id;
};

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`eligibility and assisted answers on ${label} @E2E-347`, { timeout: 120_000 }, () => {
    let h: Handle;
    beforeEach(async () => {
      resetDbForTests(); migrate(); await loadDemoGeoAsync(); setBatching({ flushMs: 3_600_000, flushItems: 10_000 }); stopResponseTimer();
      h = await make(); setSurveyDb(h.db);
    });
    afterEach(async () => { setSurveyDb(null); stopResponseTimer(); setBatching(null); setSurveySource(null); setOpenSurveyList(null); await h.done(); });
    const use = (...list: ReturnType<typeof phoneSurvey>[]) => { setSurveySource((id) => list.find((s) => s.id === id) ?? null); setOpenSurveyList(() => list.filter((s) => s.status === "open")); };

    it("the scope checks give the expected answers", async () => {
      const scope = (state: string, units = {}) => ({ state, units });
      const village = (v: string, sc: ReturnType<typeof scope>) => villageInScopeAsync(v, sc);
      expect(await village("DEMO-V-KLR", scope("AP"))).toBe(true);
      expect(await village("DEMO-V-KLR", scope("TG"))).toBe(false);
      expect(await village("DEMO-V-HNK", scope("TG"))).toBe(true);
      expect(await village("DEMO-V-KLR", scope("AP", { district: ["D-GNT"] }))).toBe(true);
      expect(await village("DEMO-V-KLR", scope("AP", { ac_no: ["999"] }))).toBe(false);
      expect(await village("DEMO-V-BPL", scope("AP", { village: ["DEMO-V-BPL"] }))).toBe(true);
      expect(await village("nope", scope("AP"))).toBe(false);
      expect(await mandalInScopeAsync("DEMO-M-KLP", scope("AP"))).toBe(true);
      expect(await mandalInScopeAsync("DEMO-M-KLP", scope("TG"))).toBe(false);
      expect(await mandalInScopeAsync("DEMO-M-KLP", scope("AP", { village: ["DEMO-V-BPL"] }))).toBe(true);
      expect(await mandalInScopeAsync("DEMO-M-KLP", scope("AP", { constituency: ["DEMO-C-TNL"] }))).toBe(true);
      expect(await mandalInScopeAsync("DEMO-M-KLP", scope("AP", { constituency: ["DEMO-C-WGE"] }))).toBe(false);
      expect(await mandalInScopeAsync("DEMO-D-GNT", scope("AP"))).toBe(false); // not a mandal
      expect(await mandalInScopeAsync("zzz", scope("AP"))).toBe(false);
      expect([await stateCodeOfUnitAsync("DEMO-V-KLR"), await stateCodeOfUnitAsync("DEMO-V-HNK"), await stateCodeOfUnitAsync("nope")]).toEqual(["AP", "TG", null]);
    });

    it("the eligibility verdict, with its words, for every kind of person", async () => {
      const s = phoneSurvey();
      const verdict = async (id: string, survey: ReturnType<typeof phoneSurvey> | null = s) => { const e = await checkEligibilityAsync(id, survey, T0); return isIneligible(e) ? { ok: false, code: e.code, status: e.status } : { ok: true, tier: e.tier, quality: e.quality, mandal: e.mandal }; };
      expect(await verdict(await mk())).toEqual({ ok: true, tier: "T1", quality: "normal", mandal: "DEMO-M-KLP" });
      expect(await verdict(await mk(["voip"]))).toEqual({ ok: true, tier: "T1", quality: "low", mandal: "DEMO-M-KLP" });
      expect(await verdict(await mk(["recently_reissued"]))).toEqual({ ok: false, code: "number_recycled", status: 403 });
      expect(await verdict(await mk([], null))).toEqual({ ok: false, code: "residence_missing", status: 403 });
      expect(await verdict(await mk([], "DEMO-V-HNK"))).toEqual({ ok: false, code: "outside_scope", status: 403 });
      expect(await verdict(await mk([], "DEMO-V-KLR", "T0"))).toEqual({ ok: false, code: "tier_too_low", status: 403 });
      expect(await verdict(await mk([], "DEMO-V-KLR", "T1", T0.toISOString()))).toEqual({ ok: false, code: "account_too_new", status: 403 });
      expect(await verdict("nobody")).toEqual({ ok: false, code: "person_not_found", status: 401 });
      expect(await verdict(await mk(), null)).toEqual({ ok: false, code: "survey_not_found", status: 404 });
      expect(await verdict(await mk(), phoneSurvey({ status: "closed" }))).toEqual({ ok: false, code: "survey_not_open", status: 409 });
    });

    it("a person answers an assisted survey once, also when the call is repeated at the same moment", async () => {
      const s = phoneSurvey(); use(s);
      const who = await mk();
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
      const who = await mk();
      await h.db.exec("DROP TABLE response_journal;");
      await expect(submitAssistedAsync(who, s.id, { q1: "a", q2: 4 }, T0)).rejects.toBeDefined();
      expect(getDb().prepare("SELECT 1 FROM has_responded WHERE person_id = ?").get(who)).toBeUndefined();
    });

    it("the refusals are the same: wrong channel, outside scope, unknown survey", async () => {
      const political = phoneSurvey({ topic_class: "political" }), plain = phoneSurvey(); use(political, plain);
      await expect(submitAssistedAsync(await mk(), political.id, {}, T0)).rejects.toMatchObject({ code: "channel_not_allowed", status: 403 });
      await expect(submitAssistedAsync(await mk([], "DEMO-V-HNK"), plain.id, {}, T0)).rejects.toMatchObject({ code: "outside_scope", status: 403 });
      await expect(submitAssistedAsync(await mk(), "no-such", {}, T0)).rejects.toMatchObject({ code: "survey_not_found", status: 404 });
    });

    it("the phone driver walks the turns of a call", async () => {
      const s = phoneSurvey(); use(s);
      const a = await mk(), b = await mk();
      expect((await listAssistedSurveysAsync(a, T0)).map((x) => x.id)).toEqual([s.id]);
      const first = await ivrSurveyStepAsync(a, "svy", undefined, T0);
      expect(first).toMatchObject({ kind: "ask", state: `svy:${s.id}:`, notice: true, question: { index: 1, of: 2, text_en: "Is water supply reliable?" } });
      expect(await ivrSurveyStepAsync(b, "svy", undefined, T0)).toEqual(first); // the same first turn for another eligible caller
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
