import { expect, it } from "vitest";
import { IssueCore, type NewIssue } from "../../server/data/repos/issueCore";
import { IssueReads } from "../../server/data/repos/issueReads";
import { onBothEngines } from "./issuesRepoHarness";

/** Public list, detail and moderation-queue reads of the issues store on the data layer (S-251). */
const T = "2026-11-29T10:00:00.000Z", T2 = "2026-11-29T11:00:00.000Z", T3 = "2026-11-29T12:00:00.000Z";
const issue = (id: string, o: Partial<NewIssue> = {}): NewIssue => ({
  id, category: "water", desc_en: "Pipe burst near school", desc_te: "పైపు పగిలింది", photo_ref: null, voice_ref: null, lat: 16.5, lon: 81.5, village_lgd: "V1", department: "Water",
  moderation: "ok", moderation_reason: null, reporter_id: "rep-" + id, created_at: T, sla_due: T3, gps_enc: null, gps_exact_until: null, ...o,
});

onBothEngines("issue public and moderation reads", "@E2E-326", (on) => {
  it("lists visible issues newest first with a keyset cursor, support counts and both-script search", () => on(async (db) => {
    const core = new IssueCore(db), reads = new IssueReads(db);
    await core.insert(issue("a")); await core.insert(issue("b", { created_at: T2 })); await core.insert(issue("c", { created_at: T2, village_lgd: "V2" }));
    await core.insert(issue("h", { created_at: T3, moderation: "held", moderation_reason: "accusation" }));
    await core.addMeToo("b", "p1", T, 0); await core.addMeToo("b", "p2", T, 0);
    const all = await reads.publicList([], [], null);
    expect(all.map((r) => [r.id, r.support])).toEqual([["c", 0], ["b", 2], ["a", 0]]);
    expect((await reads.publicList([], [], { created: T2, id: "c" })).map((r) => r.id)).toEqual(["b", "a"]);
    expect((await reads.publicList(["i.village_lgd = ?"], ["V2"], null)).map((r) => r.id)).toEqual(["c"]);
    expect((await reads.publicList(["(lower(i.desc_en) LIKE ? OR i.desc_te LIKE ?)"], ["%school%", "%SCHOOL%"], null))).toHaveLength(3);
    expect((await reads.publicList(["(lower(i.desc_en) LIKE ? OR i.desc_te LIKE ?)"], ["%పగిలింది%", "%పగిలింది%"], null))).toHaveLength(3);
  }));

  it("the moderation queue pages oldest first, carries the pending appeal, and the counts follow decisions", () => on(async (db) => {
    const core = new IssueCore(db), reads = new IssueReads(db);
    await core.insert(issue("ok1"));
    await core.insert(issue("h1", { moderation: "held", moderation_reason: "accusation,role_named" }));
    await core.insert(issue("h2", { created_at: T2, moderation: "held", moderation_reason: "accusation" }));
    await core.insert(issue("down", { created_at: T3, moderation: "taken_down", moderation_reason: "abusive_language" }));
    await core.insertAppeal({ id: "ap1", issue_id: "h2", person_id: "x", reason: "please look", at: T3 });
    const first = await reads.heldPage("held", null, 1);
    expect(first.map((r) => [r.id, r.appeal_id])).toEqual([["h1", null]]);
    expect((await reads.heldPage("held", { created: T, id: "h1" }, 10)).map((r) => [r.id, r.appeal_id, r.appeal_reason, r.mod_escalated])).toEqual([["h2", "ap1", "please look", 0]]);
    expect((await reads.heldPage("taken_down", null, 10)).map((r) => r.id)).toEqual(["down"]);
    await core.update("h1", { mod_escalated: 1 });
    expect((await reads.heldPage("escalated", null, 10)).map((r) => r.id)).toEqual(["h1"]);
    await core.recordModeration({ id: "m1", issue_id: "h1", actor_id: "mod", decision: "approve", note: null, reasons: null, at: T3 });
    await core.closeAppeals("h2", "release", T3);
    const c = await reads.moderationCounts("");
    expect(c).toMatchObject({ total: 4, held: 3, approved: 1, rejected: 0, waiting: 2 });
    expect(c.appeals).toEqual([{ at: T3, decided_at: T3 }]);
    expect(c.reasons.sort()).toEqual(["abusive_language", "accusation", "accusation,role_named"]);
    expect((await reads.moderationCounts("2026-11-30")).total).toBe(0);
    expect((await reads.appealsOf("h2")).map((a) => a.status)).toEqual(["release"]);
    await core.insertAppeal({ id: "ap0", issue_id: "h2", person_id: "x", reason: "again", at: T3 });
    expect((await reads.appealsOf("h2")).map((a) => a.status)).toEqual(["pending", "release"]);
    await core.closeAppeals("h2", "uphold", T3);
    await core.insertAppeal({ id: "aa", issue_id: "h2", person_id: "x", reason: "third", at: T3 });
    await core.closeAppeals("h2", "release", T3);
    expect((await reads.appealsOf("h2")).map((a) => a.status)).toEqual(["release", "uphold", "release"]); // newest first even when filed in the same instant
  }));

  it("the timeline is in event order and rebuttals in time order", () => on(async (db) => {
    const core = new IssueCore(db), reads = new IssueReads(db);
    await core.insert(issue("a"));
    await core.addEvent("a", "reported", null, T); await core.addEvent("a", "status", { status: "Assigned" }, T);
    expect((await reads.timeline("a")).map((e) => [e.type, e.status])).toEqual([["reported", null], ["status", "Assigned"]]);
    await core.insertRebuttal({ id: "r2", issue_id: "a", officer_tag: "t", text: "later", at: T2, author_id: "o" });
    await core.insertRebuttal({ id: "r1", issue_id: "a", officer_tag: "t", text: "first", at: T, author_id: "o" });
    expect((await reads.rebuttalsOf("a")).map((r) => r.text)).toEqual(["first", "later"]);
  }));
});
