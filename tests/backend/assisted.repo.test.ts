import { expect, it } from "vitest";
import { AssistedStore } from "../../server/data/repos/assisted";
import { onBothEngines } from "./issuesRepoHarness";

/** Assisted participation tables on the data layer (S-251). */
const T = "2026-11-29T10:00:00.000Z", T2 = "2026-11-29T11:00:00.000Z", FAR = "2026-12-29T10:00:00.000Z";
const pair = (id: string, o: Record<string, string> = {}) => ({ id, village_lgd: "V1", label: "పొదుపు సంఘం", member_a: "a-" + id, member_b: "b-" + id, formed_by: "coord", at: T, ...o });
const issue = (id: string) => ({ id, category: "water", desc_en: "Pump broken", desc_te: "పంపు పాడైంది", village_lgd: "V1", department: "Water", moderation: "ok" as const, moderation_reason: null, sla_due: FAR, at: T });
const rec = (id: string, pairId: string) => ({ issue_id: id, pair_id: pairId, village_lgd: "V1", consent_by_a: "a", consent_by_b: "b", receipt_code_hash: "h-" + id, recheck_state: "queued", recheck_due: FAR, at: T });

onBothEngines("assisted participation store", "@E2E-330", (on) => {
  it("records arriving together cannot pass a daily cap, because the village's pairs are locked first", () => on(async (db) => {
    const s = new AssistedStore(db);
    await s.insertPair(pair("p1")); await s.insertPair(pair("p2"));
    const CAP = 3;
    const attempt = (n: number) => db.tx(async (tx) => {
      const t = new AssistedStore(tx);
      await t.lockVillagePairs("V1");
      if ((await t.villageRecordsSince("V1", T)) >= CAP) return false;
      const id = "i" + n, p = n % 2 ? "p1" : "p2";
      await t.insertIssue(issue(id)); await t.insertRecord(rec(id, p));
      return true;
    });
    const done = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(attempt));
    expect(done.filter(Boolean)).toHaveLength(CAP);
    expect(await s.villageRecordsSince("V1", T)).toBe(CAP);
  }));

  it("a record is deleted once, a request decided once, and the same volunteer is not paired twice at the same moment", () => on(async (db) => {
    const s = new AssistedStore(db);
    await s.insertPair(pair("p1")); await s.insertIssue(issue("i1")); await s.insertRecord(rec("i1", "p1"));
    expect((await Promise.all([1, 2, 3].map(() => db.tx((tx) => new AssistedStore(tx).markDeleted("i1", T2))))).filter(Boolean)).toHaveLength(1);
    expect(await s.record("i1")).toMatchObject({ recheck_state: "deleted", recheck_due: null, deleted_at: T2, flagged: 0 });
    await s.insertRequest({ id: "r1", action: "disable", reason: "pause", requested_by: "x", status: "pending", created_at: T, expires_at: FAR, target: null });
    await expect(s.insertRequest({ id: "r1", action: "disable", reason: "pause", requested_by: "y", status: "pending", created_at: T, expires_at: FAR, target: null })).rejects.toMatchObject({ kind: "unique" });
    expect((await Promise.all([1, 2, 3].map(() => s.decideRequest("r1", "approved", "z", T2)))).filter(Boolean)).toHaveLength(1);
    expect(await s.killAction()).toBe("disable");
    expect(await s.latestDecidedAt(["disable", "enable"], null)).toBe(T2);
    const join = (id: string) => db.tx(async (tx) => {
      const t = new AssistedStore(tx);
      if (await t.activePairOf("same", true)) return false;
      await t.insertPair(pair(id, { member_a: "same" }));
      return true;
    });
    expect((await Promise.all(["q1", "q2"].map(join))).filter(Boolean)).toHaveLength(1);
  }));

  it("counts, the queue order, the public segment and area decisions read the same on both engines", () => on(async (db) => {
    const s = new AssistedStore(db);
    await s.insertPair(pair("p1"));
    for (const id of ["i1", "i2"]) { await s.insertIssue(issue(id)); await s.insertRecord(rec(id, "p1")); }
    await s.flag("i2", FAR);
    expect((await s.queue()).map((r) => [r.issue_id, r.flagged])).toEqual([["i2", 1], ["i1", 0]]);
    await s.insertRecheck({ id: "c1", record_id: "i1", reviewer_id: "rv", outcome: "confirmed", note: null, at: T2 });
    await s.setRecheckState("i1", "confirmed");
    expect(await s.pairCounts("p1")).toEqual({ records: 2, confirmed: 1, not_confirmed: 0, unreachable: 0, queued: 1 });
    expect(await s.outcomes("p1", null)).toEqual(["confirmed"]);
    expect(await s.outcomes("p1", T2)).toEqual([]);
    expect((await s.segment({ village: "V1" }, 10)).map((r) => r.id)).toEqual(["i2", "i1"]);
    expect(await s.channelCounts(T)).toEqual([{ village_lgd: "V1", channel: "assisted", c: 2 }]);
    await s.insertRequest({ id: "h1", action: "village_suspend", reason: "stop", requested_by: "x", status: "approved", created_at: T, expires_at: T, decided_by: "x", decided_at: T, target: "V1" });
    expect((await s.areaDecisions()).map((r) => [r.action, r.target])).toEqual([["village_suspend", "V1"]]);
  }));
});
