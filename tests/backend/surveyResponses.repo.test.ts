import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { flushResponsesAsync, setBatching, spendAndJournal, stopResponseTimer, type ResponseRecord } from "../../server/civic/surveys/responses";
import { SurveyResponseStore } from "../../server/data/repos/surveyResponses";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/** Spent tokens, the response journal and signing keys on the data layer (S-252): one credential gives one response, also under simultaneous requests. */
const rec = (n: number, kind: "app" | "assisted" = "app"): ResponseRecord => ({ survey_id: "s1", answers: { q: "option " + n + " 🙂" }, strata: { age_band: "25-34", gender: "F", tier: "T1", quality: "normal", mandal: "M1" }, kind });

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`survey responses on ${label} @E2E-342`, { timeout: 120_000 }, () => {
    let h: Handle;
    beforeEach(async () => { resetDbForTests(); migrate(); setBatching({ flushMs: 3_600_000, flushItems: 10_000 }); h = await make(); setSurveyDb(h.db); }, 60_000);
    afterEach(async () => { setSurveyDb(null); stopResponseTimer(); setBatching(null); await h.done(); }, 60_000);
    const store = () => new SurveyResponseStore(h.db);

    it("one token spent many times at once records exactly one answer", async () => {
      const r = await Promise.all(Array.from({ length: 16 }, (_, i) => spendAndJournal("s1", "token-a", rec(i))));
      expect(r.filter(Boolean)).toHaveLength(1);
      expect(await store().pending()).toBe(1);
      expect(await spendAndJournal("s1", "token-a", rec(99))).toBe(false);
      expect(await spendAndJournal("s2", "token-a", rec(1))).toBe(true); // the same hash under another survey is another credential
    });
    it("different tokens spent at once are all recorded", async () => {
      const r = await Promise.all(Array.from({ length: 30 }, (_, i) => spendAndJournal("s1", "token-" + i, rec(i))));
      expect(r.every(Boolean)).toBe(true);
      expect(await store().pending()).toBe(30);
    });
    it("a token is not spent when the answer cannot be journalled", async () => {
      await h.db.exec("DROP TABLE response_journal;");
      await expect(spendAndJournal("s1", "token-a", rec(1))).rejects.toBeDefined();
      expect(await h.db.all("SELECT * FROM spent_token")).toEqual([]);
    });
    it("flushes running at the same time move every journalled response exactly once, into the table of its channel", async () => {
      for (let i = 0; i < 24; i++) await spendAndJournal("s1", "token-" + i, rec(i, i % 4 === 0 ? "assisted" : "app"));
      const moved = await Promise.all([flushResponsesAsync(), flushResponsesAsync(), flushResponsesAsync()]);
      expect(moved.reduce((a, b) => a + b, 0)).toBe(24);
      expect(await store().pending()).toBe(0);
      expect(await store().counts("s1")).toEqual({ app: 18, assisted: 6 });
      const answers = (await h.db.all<{ answers: string }>("SELECT answers FROM survey_response UNION ALL SELECT answers FROM survey_response_assisted")).map((r) => r.answers);
      expect(new Set(answers).size).toBe(24);
      expect(answers).toContain(JSON.stringify({ q: "option 5 🙂" }));
      expect(await flushResponsesAsync()).toBe(0);
    });
    it("inserts in the order the shuffle gives, with fresh ids", async () => {
      const seen: string[] = [];
      setBatching({ flushMs: 3_600_000, flushItems: 10_000, shuffle: (a) => [...a].reverse(), onFlush: (b) => seen.push(...b.map((x) => x.id)) });
      for (let i = 0; i < 3; i++) await spendAndJournal("s1", "token-" + i, rec(i));
      const journal = (await store().journalRows()).map((r) => r.id);
      expect(await flushResponsesAsync()).toBe(3);
      expect(seen).toHaveLength(3);
      expect(seen.filter((id) => journal.includes(id))).toEqual([]);
    });
    it("the first signing key stored for a survey and class stays", async () => {
      const k = (n: string) => ({ n_b64: n, e_b64: "AQAB", bits: 2048, d_enc: "enc-" + n });
      await Promise.all([store().addSigningKey("s1", "T1", k("first")), store().addSigningKey("s1", "T1", k("second"))]);
      const kept = (await store().signingKey("s1", "T1"))!;
      await store().addSigningKey("s1", "T1", k("third"));
      expect(await store().signingKey("s1", "T1")).toEqual(kept);
      expect(["first", "second"]).toContain(kept.n_b64);
      expect(typeof kept.bits).toBe("number");
      expect(await store().signingKey("s1", "T2")).toBeUndefined();
    });
  });
}
suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
