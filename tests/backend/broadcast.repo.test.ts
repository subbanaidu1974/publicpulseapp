import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { answerPoll, createPoll, pendingFor } from "../../server/civic/broadcast";
import { setSurveyDb, surveyTx } from "../../server/civic/surveys/db";
import { BroadcastStore } from "../../server/data/repos/broadcast";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/** Broadcast polls on the data layer (S-252): the one-answer rule, the open-poll cap and the counters hold when requests arrive together. */
const NOW = new Date("2026-12-01T10:00:00.000Z");
const poll = (n = 1) => ({
  title_en: "Water supply poll " + n, title_te: "తాగునీరు 🙂",
  questions: [{ kind: "single", text_en: "How reliable is your water?", options: [{ label_en: "Reliable" }, { label_en: "Not reliable" }] }, { kind: "multi", text_en: "Which sources do you use?", options: [{ label_en: "Tap" }, { label_en: "Borewell" }, { label_en: "Tanker" }] }],
});

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`broadcast polls on ${label} @E2E-341`, { timeout: 120_000 }, () => {
    let h: Handle;
    beforeEach(async () => { resetDbForTests(); migrate(); h = await make(); setSurveyDb(h.db); });
    afterEach(async () => { setSurveyDb(null); await h.done(); });
    const store = () => new BroadcastStore(h.db);

    it("stores a poll with a zero counter per option and Telugu text intact", async () => {
      const p = await createPoll("admin-1", poll(), NOW);
      expect(p).toMatchObject({ title_te: "తాగునీరు 🙂", opened_at: NOW.toISOString() });
      const c = await store().counts(p.id);
      expect(c.length).toBe(3 + 4);
      expect(c.every((x) => x.n === 0)).toBe(true);
    });
    it("the same account answering many times at once counts exactly once", async () => {
      const p = await createPoll("admin-1", poll(), NOW);
      const r = await Promise.allSettled(Array.from({ length: 12 }, () => answerPoll("person-1", p.id, [[0], [2, 0]], NOW)));
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "already_answered" });
      expect(await store().responses(p.id)).toBe(1);
      expect((await store().counts(p.id)).reduce((n, x) => n + x.n, 0)).toBe(3);
      expect(await pendingFor("person-1", [], NOW)).toBeNull();
      expect((await pendingFor("person-2", [], NOW))?.id).toBe(p.id);
    });
    it("many accounts answering at once lose no vote", async () => {
      const p = await createPoll("admin-1", poll(), NOW);
      await Promise.all(Array.from({ length: 25 }, (_, i) => answerPoll("person-" + i, p.id, [[i % 2], i % 3 === 0 ? [1, 0] : [0, 1]], NOW)));
      expect(await store().responses(p.id)).toBe(25);
      const c = await store().counts(p.id);
      const n = (q: number, o: number) => c.find((x) => x.q === q && x.opt === o)!.n;
      expect([n(0, 0), n(0, 1), n(1, 0), n(1, 1)]).toEqual([13, 12, 25, 25]);
    });
    it("the cap of three open polls holds when admins create at the same time", async () => {
      const r = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => createPoll("admin-" + i, poll(i), NOW)));
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3);
      for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "too_many_open" });
      expect(await store().openCount()).toBe(3);
    });
    it("a closed or past-due poll takes no answer, and a refused answer leaves nothing behind", async () => {
      const p = await createPoll("admin-1", { ...poll(), closes_at: new Date(NOW.getTime() + 60_000).toISOString() }, NOW);
      await expect(answerPoll("person-1", p.id, [[0], [9]], NOW)).rejects.toMatchObject({ code: "bad_option" });
      expect(await store().responses(p.id)).toBe(0);
      await expect(answerPoll("person-1", p.id, [[0], [0]], new Date(NOW.getTime() + 120_000))).rejects.toMatchObject({ code: "closed" });
      expect((await store().get(p.id))!.status).toBe("closed");
      await expect(answerPoll("person-1", "nope", [], NOW)).rejects.toMatchObject({ code: "not_found" });
    });
    it("a failure after the first write rolls the whole answer back", async () => {
      const p = await createPoll("admin-1", poll(), NOW);
      await expect(surveyTx(async (tx) => { const s = new BroadcastStore(tx); expect(await s.markAnswered(p.id, "x")).toBe(true); await s.count(p.id, [[0], [0]]); throw new TypeError("boom"); })).rejects.toThrow(TypeError);
      expect(await store().responses(p.id)).toBe(0);
      expect((await store().counts(p.id)).every((x) => x.n === 0)).toBe(true);
    });
  });
}
suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
