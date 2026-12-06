import { expect, it } from "vitest";
import { IssueCore, type NewIssue } from "../../server/data/repos/issueCore";
import { IssueReads } from "../../server/data/repos/issueReads";
import { IssueSweep } from "../../server/data/repos/issueSweep";
import { onBothEngines } from "./issuesRepoHarness";

/** The periodic sweep and the feed, queue and metric reads of the issues store on the data layer (S-251). */
const T = "2026-11-29T10:00:00.000Z", LATER = "2026-12-09T10:00:00.000Z", NEXT = "2026-12-12T10:00:00.000Z";
const issue = (id: string, o: Partial<NewIssue> = {}): NewIssue => ({
  id, category: "water", desc_en: "Pipe burst", desc_te: "పైపు పగిలింది", photo_ref: null, voice_ref: null, lat: 16.5, lon: 81.5, village_lgd: "V1", department: "Water",
  moderation: "ok", moderation_reason: null, reporter_id: "rep-" + id, created_at: T, sla_due: "2026-11-30T10:00:00.000Z", gps_enc: null, gps_exact_until: null, ...o,
});

onBothEngines("issue sweep and reads", "@E2E-324", (on) => {
  it("two sweeps at the same moment close a window once, and the neighbours' votes decide", () => on(async (db) => {
    const core = new IssueCore(db), sweep = new IssueSweep(db);
    for (const id of ["a", "b", "c"]) { await core.insert(issue(id)); await core.update(id, { status: "Resolved", confirm_deadline: "2026-12-01T00:00:00.000Z" }); }
    for (const p of ["n1", "n2", "n3"]) { await core.addSample("a", p); await core.addSample("b", p); }
    await core.vote("a", "n1", "reopen"); await core.vote("a", "n2", "reopen"); await core.vote("a", "n3", "confirm");
    await core.vote("b", "n1", "confirm");
    expect((await sweep.dueConfirmations(LATER)).map((i) => i.id)).toEqual(["a", "b", "c"]);
    const results = await Promise.all(["a", "b", "c"].flatMap((id) => [sweep.closeConfirmation(id, LATER, NEXT), sweep.closeConfirmation(id, LATER, NEXT)]));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await core.get("a")).toMatchObject({ status: "Reopened", sla_due: NEXT, confirm_basis: null });
    expect(await core.get("b")).toMatchObject({ status: "Confirmed", confirm_basis: "neighbours" });
    expect(await core.get("c")).toMatchObject({ status: "Confirmed", confirm_basis: "lapsed_unverified" });
    expect((await new IssueReads(db).feed(0, 50)).filter((e) => e.type === "status")).toHaveLength(3);
    expect(await sweep.closeConfirmation("a", LATER, NEXT)).toBeNull();
  }));

  it("an overdue issue moves up once however many sweeps run; at the top only the timer is re-armed; hidden issues stay", () => on(async (db) => {
    const core = new IssueCore(db), sweep = new IssueSweep(db), reads = new IssueReads(db);
    await core.insert(issue("a")); await core.insert(issue("h", { moderation: "held" }));
    expect((await sweep.overdue(LATER)).map((i) => i.id)).toEqual(["a"]);
    const step = { fromLevel: 0, level: 1, jurisdiction: "M1", slaDue: NEXT };
    expect((await Promise.all([1, 2, 3, 4].map(() => sweep.escalate("a", LATER, step)))).filter(Boolean)).toHaveLength(1);
    expect(await core.get("a")).toMatchObject({ esc_level: 1, jurisdiction_lgd: "M1", sla_due: NEXT, updated_at: LATER });
    expect(await sweep.escalate("a", "2026-12-20T00:00:00.000Z", { fromLevel: 1, level: 1, jurisdiction: "M1", slaDue: "2026-12-30T00:00:00.000Z" })).toBe(true);
    expect(await core.get("a")).toMatchObject({ esc_level: 1, updated_at: LATER, sla_due: "2026-12-30T00:00:00.000Z" });
    expect((await reads.feed(0, 50)).map((e) => e.type)).toEqual(["escalated"]);
    expect(await sweep.escalate("h", LATER, step)).toBe(false);
  }));

  it("the exact GPS point is forgotten only after its keeping time", () => on(async (db) => {
    const core = new IssueCore(db), sweep = new IssueSweep(db);
    await core.insert(issue("old", { gps_enc: "x", gps_exact_until: T })); await core.insert(issue("new", { gps_enc: "y", gps_exact_until: NEXT }));
    expect(await sweep.purgeExactGps(LATER)).toBe(1);
    expect((await core.get("old"))!.gps_enc).toBeNull();
    expect((await core.get("new"))!.gps_enc).toBe("y");
  }));

  it("the feed leaves out assisted reports and shows a hidden issue only as taken down; the queue pages in due order with support counts", () => on(async (db) => {
    const core = new IssueCore(db), reads = new IssueReads(db);
    await core.insert(issue("a", { sla_due: "2026-12-03T00:00:00.000Z" })); await core.insert(issue("b", { sla_due: "2026-12-01T00:00:00.000Z" }));
    await core.insert(issue("x")); await db.run("UPDATE issue SET channel = 'assisted' WHERE id = 'x'");
    for (const id of ["a", "b", "x"]) await core.addEvent(id, "reported", { status: "Reported", village_lgd: "V1" }, T);
    await db.run("UPDATE issue SET moderation = 'taken_down' WHERE id = 'b'");
    await core.addEvent("b", "taken_down", null, T);
    const events = await reads.feed(0, 50);
    expect(events.map((e) => [e.issue_id, e.type])).toEqual([["a", "reported"], ["b", "taken_down"]]);
    expect(await reads.hasEventAfter(events[1].seq)).toBe(false);
    expect(await reads.hasEventAfter(0)).toBe(true);
    expect((await reads.openQueue(0, 10)).map((i) => i.id)).toEqual(["x", "a"]);
    expect((await reads.openQueue(1, 10)).map((i) => i.id)).toEqual(["a"]);
    for (const p of ["p1", "p2"]) await core.addMeToo("a", p, T, 0);
    expect([...(await reads.supportOf(["a", "x"]))]).toEqual([["a", 2]]);
    expect((await reads.visible()).map((i) => i.id)).toEqual(["a"]);
    await core.insertRebuttal({ id: "r1", issue_id: "a", officer_tag: "tag", text: "on it", at: T, author_id: "z" });
    expect(await reads.rebuttalsByTag("tag")).toEqual([{ text: "on it", at: T }]);
  }));
});
