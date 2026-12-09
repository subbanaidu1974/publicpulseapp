import { describe, expect, it } from "vitest";
import { ConsultationStore, type FeedbackWrite, type NewDraft } from "../../server/data/repos/consultations";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/**
 * The consultation repository (S-252) on SQLite and on MySQL 8.4: the lifecycle statements, the unique keys that keep one row per person,
 * reviewer and recording, the append-only records, and the same list search on both engines.
 */
const T = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-21T10:00:00.000Z";

const newDraft = (id: string, over: Partial<NewDraft> = {}): NewDraft => ({
  id, creator_pseudonym: "creator", department: "Agriculture", title_en: "Marketing Amendment Bill", title_te: "సవరణ బిల్లు", bill_ref: "Draft 2026/14",
  source_url: "https://www.ap.gov.in/b.pdf", scope_state: "AP", scope_units: "{}", opens_at: T, closes_at: LATER, content_hash: "h1", draft_json: "{}", created_at: T, ...over,
});
const feedback = (id: string, over: Partial<FeedbackWrite> = {}): FeedbackWrite => ({
  id, consultation_id: "c1", clause_n: 1, person_key: "k1", stance: "support", comment: null, public_ok: 0, mod_verdict: "none", mod_reasons: "[]",
  mandal: "M1", tier: "T1", quality: "normal", net_key: "net", at: T, ...over,
});

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`consultation repository on ${label} @E2E-401`, { timeout: 120_000 }, () => {
    const withStore = async (fn: (s: ConsultationStore, h: Handle) => Promise<void>) => {
      const h = await make();
      try { await fn(new ConsultationStore(h.db), h); } finally { await h.done(); }
    };

    it("takes a consultation from draft to completed and keeps its records append-only", () => withStore(async (s, h) => {
      await s.insertDraft(newDraft("c1"));
      expect(await s.get("c1")).toMatchObject({ status: "draft", version: 1, registered_at: null });
      await s.updateDraft("c1", { ...newDraft("c1"), content_hash: "h2", title_en: "Changed title" });
      expect(await s.get("c1")).toMatchObject({ version: 2, content_hash: "h2", title_en: "Changed title" });
      const version = { version: 2, content_json: "{\"a\":1}", content_hash: "h2", note_en: null, note_te: null, created_at: T };
      expect(await s.addVersion("c1", version)).toBe(true);
      expect(await s.addVersion("c1", version)).toBe(false); // a resubmission of the same version leaves the stored one
      expect((await s.versionContents(["c1", "none"])).get("c1|2")).toBe("{\"a\":1}");
      await s.markSubmitted("c1", T, "h2");
      await s.markSubmitted("c1", LATER, "h2");
      expect((await s.get("c1"))!.registered_at).toBe(T); // the first registration stays
      await s.approve("c1", T);
      await s.open("c1", T);
      expect(await h.db.tx(async (tx) => (await new ConsultationStore(tx).lock("c1"))?.status)).toBe("open");
      expect(await s.dueToClose(T)).toEqual([]);
      expect((await s.dueToClose(LATER)).map((r) => r.id)).toEqual(["c1"]);
      expect(await s.close("c1", LATER, "closes_at")).toBe(true);
      expect(await s.close("c1", LATER, "closes_at")).toBe(false);
      await expect(s.complete("c1", LATER)).rejects.toThrow(/closing_report_required/);
      const report = { snapshot_json: "{}", snapshot_hash: "s", published_at: LATER, publisher_pseudonym: "p" };
      expect(await s.addReport("c1", report)).toBe(true);
      expect(await s.addReport("c1", report)).toBe(false);
      expect([...(await s.reported(["c1", "c2"]))]).toEqual(["c1"]);
      await s.complete("c1", LATER);
      expect(await s.get("c1")).toMatchObject({ status: "completed", completed_at: LATER });
      await s.log("c1", "completed", LATER, "{}");
      expect(await s.hasLog("c1", "completed")).toBe(true);
      expect((await s.logEntries("c1", 0, 10)).map((e) => e.kind)).toEqual(["completed"]);
      await expect(h.db.run("UPDATE consultation_log SET kind = 'x'")).rejects.toThrow(/registry_append_only/);
      await expect(h.db.run("DELETE FROM consultation_versions")).rejects.toThrow(/registry_append_only/);
    }));

    it("lists registered consultations with the same filters, search and cursor", () => withStore(async (s) => {
      await s.insertDraft(newDraft("a", { title_en: "Water Rates 100% Bill", department: "Water" }));
      await s.insertDraft(newDraft("b", { title_en: "Seed Bill", bill_ref: "SEED_1" }));
      await s.insertDraft(newDraft("draft-only", { title_en: "Hidden water draft" }));
      await s.markSubmitted("a", T, "h1");
      await s.markSubmitted("b", LATER, "h1");
      const ids = async (f: Parameters<ConsultationStore["listPublic"]>[0]) => (await s.listPublic(f)).map((r) => r.id);
      expect(await ids({})).toEqual(["b", "a"]);
      expect(await ids({ q: "water" })).toEqual(["a"]); // Latin letters match in either case on both engines
      expect(await ids({ q: "seed_1" })).toEqual(["b"]);
      expect(await ids({ q: "100%" })).toEqual(["a"]);
      expect(await ids({ q: "%" })).toEqual(["a"]); // a wildcard in the search text is only itself
      expect(await ids({ q: "సవరణ" })).toEqual(["b", "a"]);
      expect(await ids({ department: "WATER" })).toEqual(["a"]);
      expect(await ids({ state: "TS" })).toEqual([]);
      expect(await ids({ status: "in_review", cursor: [LATER, "b"] })).toEqual(["a"]);
      expect((await s.listOwn("nobody", "water")).map((r) => r.id)).toEqual(["a"]);
      expect(await s.listAll()).toHaveLength(3);
    }));

    it("keeps one feedback row per person and clause, the last edit winning", () => withStore(async (s, h) => {
      await s.insertDraft(newDraft("c1"));
      expect(await s.saveFeedback(feedback("f1"))).toBe(false);
      expect(await s.saveFeedback(feedback("f2", { stance: "oppose", comment: "Lower the fee", public_ok: 1, mod_verdict: "ok", at: LATER }))).toBe(true);
      expect(await s.saveFeedback(feedback("f3", { clause_n: 2 }))).toBe(false);
      expect(await s.saveFeedback(feedback("f4", { person_key: "k2", mod_verdict: "hold", comment: "held" }))).toBe(false);
      const mine = await s.ownFeedback("c1", "k1");
      expect(mine).toHaveLength(2);
      expect(mine[0]).toMatchObject({ clause_n: 1, stance: "oppose", edits: 1, created_at: T, updated_at: LATER });
      expect((await s.publicComments("c1", null)).map((r) => r.id)).toEqual(["f1"]);
      expect(await s.publicComments("c1", 2)).toEqual([]);
      expect((await s.heldComments("c1", false, 10)).map((r) => r.id)).toEqual(["f4"]);
      await s.setModeration("f4", "hold", true);
      expect(await s.heldComments("c1", false, 10)).toEqual([]);
      expect((await s.heldComments("c1", true, 10)).map((r) => r.id)).toEqual(["f4"]);
      expect(await s.moderationVerdict("c1", "f4")).toBe("hold");
      expect(await s.moderationVerdict("other", "f4")).toBeUndefined();
      expect(await s.participants("c1")).toBe(2);
      expect(await s.participantsByTier("c1")).toEqual([{ tier: "T1", c: 2 }]);
      expect((await s.mandalCounts("c1")).find((r) => r.clause_n === 1)).toMatchObject({ mandal: "M1", n: 2 });
      expect(await s.stanceRows("c1", 2)).toEqual([{ stance: "support", mandal: "M1" }]);
      expect((await s.commentRows("c1", true)).map((r) => r.id)).toEqual(["f4", "f1"]); // by clause, then last change
      expect((await s.commentRows("c1", false)).map((r) => r.id)).toEqual(["f1"]);
      for (const c of ["n", "n", "limited"] as const) await h.db.tx((tx) => new ConsultationStore(tx).bumpBurst("c1", "2026-12-01T10:00", c));
      expect(await s.burstTotals("c1")).toEqual({ limited: 1, peak: 2 });
      expect(await s.burstMinutes("c1", 100)).toEqual([{ minute: "2026-12-01T10:00", n: 2, limited: 1 }]);
      expect(await s.burstTotals("nothing")).toEqual({ limited: 0, peak: 0 });
    }));

    it("counts one review per reviewer and recording, replaces a department response and a stored recording", () => withStore(async (s) => {
      await s.insertDraft(newDraft("c1"));
      const review = { id: "r1", consultation_id: "c1", version: 1, content_hash: "h1", reviewer_pseudonym: "rev", decision: "approve", notes: null, at: T };
      expect(await s.addPanelReview(review)).toBe(true);
      expect(await s.addPanelReview({ ...review, id: "r2" })).toBe(false);
      expect(await s.addPanelReview({ ...review, id: "r3", reviewer_pseudonym: "rev2" })).toBe(true);
      expect(await s.approvals("c1", "h1")).toBe(2);
      expect(await s.panelReviews("c1")).toHaveLength(2);

      const audio = { id: "a1", consultation_id: "c1", clause_n: 1, group_key: "farmers", file_id: "f.ogg", reviewer_pseudonym: "rev", at: T };
      expect(await s.addAudioReview(audio)).toBe(true);
      expect(await s.addAudioReview({ ...audio, id: "a2" })).toBe(false);
      expect(await s.isAudioReviewed("c1", 1, "farmers", "f.ogg")).toBe(true);
      expect(await s.reviewedAudio("c1", 1)).toEqual([{ group_key: "farmers", file_id: "f.ogg" }]);
      const file = { id: "x1", consultation_id: "c1", clause_n: 1, group_key: "farmers", file_id: "f.ogg", mime: "audio/ogg", bytes: 10, sha256: "a", path: "c1/a.ogg", uploader_pseudonym: "u", uploaded_at: T };
      await s.replaceAudioFile(file);
      await s.replaceAudioFile({ ...file, id: "x2", bytes: 20, path: "c1/b.ogg" });
      expect(await s.audioFile("c1", "f.ogg")).toMatchObject({ id: "x2", bytes: 20, path: "c1/b.ogg" });

      await s.saveFeedback(feedback("f1", { comment: "A comment" }));
      expect(await s.hasComment("c1", "f1")).toBe(true);
      expect(await s.hasComment("c1", "nope")).toBe(false);
      const read = { id: "cr1", consultation_id: "c1", feedback_id: "f1", reviewer_pseudonym: "rev", reviewer_role: "officer", at: T };
      expect(await s.addCommentReview(read)).toBe(true);
      expect(await s.addCommentReview({ ...read, id: "cr2" })).toBe(false);
      expect(await s.addMachineItem({ consultation_id: "c1", feedback_id: "f1", reviewer_name: "tool", at: T })).toBe(true);
      expect(await s.addMachineItem({ consultation_id: "c1", feedback_id: "f1", reviewer_name: "tool", at: T })).toBe(false);
      expect(await s.coverage("c1")).toEqual({ comments: 1, human: 1, machine: 1, roles: [{ r: "officer", c: 1 }], machines: [{ r: "tool", c: 1 }] });

      await s.addTheme("c1", { id: "t1", clause_n: null, label_en: "Fees", label_te: null, source: "human", author_role: "officer", at: T });
      expect((await s.themes("c1")).map((t) => t.label_en)).toEqual(["Fees"]);
      const response = { id: "p1", consultation_id: "c1", clause_n: 1, kind: "response" as const, text_en: "First answer", text_te: null, author_pseudonym: "u", at: T };
      await s.saveResponse(response);
      await s.saveResponse({ ...response, id: "p2", kind: "no_change", text_en: "Second answer", at: LATER });
      expect(await s.responses("c1")).toEqual([{ clause_n: 1, kind: "no_change", text_en: "Second answer", text_te: null, at: LATER }]);

      await s.addCorrection({ id: "co1", consultation_id: "c1", from_version: 1, to_version: 2, content_json: "{}", content_hash: "h2", reason_en: "A typo", reason_te: null, creator_pseudonym: "creator", created_at: T });
      expect(await s.hasPendingCorrection("c1")).toBe(true);
      await s.decideCorrection("co1", "applied", LATER);
      await s.setVersion("c1", 2, "h2");
      expect(await s.hasPendingCorrection("c1")).toBe(false);
      expect(await s.correction("c1", "co1")).toMatchObject({ status: "applied", decided_at: LATER });
      expect(await s.corrections("c1", "pending")).toEqual([]);
      expect(await s.corrections("c1")).toHaveLength(1);
      expect(await s.get("c1")).toMatchObject({ version: 2, content_hash: "h2" });
    }));
  });
}

suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
