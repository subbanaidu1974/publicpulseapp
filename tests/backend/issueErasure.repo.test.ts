import { expect, it } from "vitest";
import { IssueErasure } from "../../server/data/repos/issueErasure";
import type { Db } from "../../server/data/types";
import { onBothEngines } from "./issuesRepoHarness";

/** S-251 stage two: the issues-store erasure queries run the same on SQLite and MySQL, leave other people's rows alone, and can be run twice. */
const ME = "pseud-me", OTHER = "pseud-other", NOW = "2026-03-01T10:00:00.000Z";

async function seed(db: Db): Promise<void> {
  for (const [id, reporter] of [["i1", ME], ["i2", OTHER]]) {
    await db.run("INSERT INTO issue (id,category,village_lgd,department,status,reporter_id,created_at,updated_at,gps_enc,gps_exact_until) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [id, "water", "V1", "d", "Open", reporter, NOW, NOW, "enc", NOW]);
  }
  for (const p of [ME, OTHER]) {
    await db.run("INSERT INTO issue_me_too (issue_id,person_id,at,self) VALUES (?,?,?,1)", ["i2", p, NOW]);
    await db.run("INSERT INTO issue_sample (issue_id,person_id,vote) VALUES (?,?,?)", ["i2", p, "yes"]);
  }
  await db.run("INSERT INTO issue_appeal (id,issue_id,person_id,reason,status,at) VALUES (?,?,?,?,?,?)", ["a1", "i1", ME, "because", "open", NOW]);
  await db.run("INSERT INTO issue_appeal (id,issue_id,person_id,reason,status,at) VALUES (?,?,?,?,?,?)", ["a2", "i2", OTHER, "other reason", "open", NOW]);
  for (const [id, a] of [["r1", ME], ["r2", OTHER]]) await db.run("INSERT INTO officer_rebuttal (id,issue_id,officer_tag,text,at,author_id) VALUES (?,?,?,?,?,?)", [id, "i2", "off", "text", NOW, a]);
  for (const [id, a] of [["m1", ME], ["m2", OTHER]]) await db.run("INSERT INTO moderation_action (id,issue_id,actor_id,decision,note,at) VALUES (?,?,?,?,?,?)", [id, "i2", a, "approve", "note", NOW]);
  await db.run("INSERT INTO lexicon_change (id,op,list,term,status,proposer_id,approvals,rejected_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)", ["l1", "add", "abuse.en", "t1", "pending", ME, JSON.stringify([OTHER, ME]), ME, NOW]);
  await db.run("INSERT INTO lexicon_change (id,op,list,term,status,proposer_id,approvals,created_at) VALUES (?,?,?,?,?,?,?,?)", ["l2", "add", "abuse.en", "t2", "pending", OTHER, JSON.stringify([OTHER]), NOW]);
  for (const [id, a] of [["p1", ME], ["p2", OTHER]]) {
    await db.run("INSERT INTO rep_reply (id,issue_id,version,author_id,constituency,body,status,created_at,decided_by) VALUES (?,?,?,?,?,?,?,?,?)", [id, id, 1, a, "C1", "body", "published", NOW, a]);
  }
  for (const [id, a, b] of [["ap1", ME, OTHER], ["ap2", OTHER, "third"]]) {
    await db.run("INSERT INTO assist_pair (id,village_lgd,member_a,member_b,formed_by,status,created_at) VALUES (?,?,?,?,?,?,?)", [id, "V1", a, b, a, "active", NOW]);
  }
  await db.run("INSERT INTO ivr_call (call_id,phone_enc,state,person_keys,created_at,expires_at) VALUES (?,?,?,?,?,?)", ["c1", "x", "pin", ` ${ME} ${OTHER} `, 1, 2]);
  await db.run("INSERT INTO ivr_call (call_id,phone_enc,state,person_keys,created_at,expires_at) VALUES (?,?,?,?,?,?)", ["c2", "x", "pin", ` ${OTHER} `, 1, 2]);
}

const one = <T>(db: Db, sql: string, p: string[]) => db.get<T>(sql, p);

onBothEngines("issues-store erasure queries", "@E2E-354", (on) => {
  it("unlinks the person everywhere in the issues store, keeps the public record and other people, and is idempotent", () => on(async (db) => {
    await seed(db);
    const er = new IssueErasure(db);
    for (let run = 0; run < 2; run++) {
      await er.reporter([ME]); await er.meToo([ME]); await er.samples([ME]); await er.appeals([ME]); await er.officerRebuttals([ME]);
      await er.moderation([ME]); await er.repReply([ME]); await er.assistedPseudonyms([ME], NOW); await er.ivrCalls([ME]);

      expect(await one(db, "SELECT reporter_id, gps_enc, gps_exact_until FROM issue WHERE id = ?", ["i1"])).toEqual({ reporter_id: "erased", gps_enc: null, gps_exact_until: null });
      expect((await one<{ reporter_id: string; gps_enc: string }>(db, "SELECT reporter_id, gps_enc FROM issue WHERE id = ?", ["i2"]))).toEqual({ reporter_id: OTHER, gps_enc: "enc" });
      const supporters = await db.all<{ person_id: string; self: number }>("SELECT person_id, self FROM issue_me_too WHERE issue_id = 'i2' ORDER BY person_id");
      expect(supporters).toHaveLength(2); // the count survives
      expect(supporters.find((s) => s.person_id === OTHER)).toBeTruthy();
      expect(supporters.find((s) => s.person_id === ME)).toBeUndefined();
      expect(supporters.filter((s) => s.person_id.startsWith("erased:"))).toHaveLength(1);
      expect(Number(supporters.find((s) => s.person_id.startsWith("erased:"))!.self)).toBe(0);
      expect((await db.all("SELECT * FROM issue_sample")).map((r) => (r as { person_id: string }).person_id)).toEqual([OTHER]);
      expect(await one(db, "SELECT person_id, reason FROM issue_appeal WHERE id = ?", ["a1"])).toEqual({ person_id: "erased", reason: null });
      expect(await one(db, "SELECT person_id, reason FROM issue_appeal WHERE id = ?", ["a2"])).toEqual({ person_id: OTHER, reason: "other reason" });
      expect(await one(db, "SELECT author_id FROM officer_rebuttal WHERE id = ?", ["r1"])).toEqual({ author_id: null });
      expect(await one(db, "SELECT author_id FROM officer_rebuttal WHERE id = ?", ["r2"])).toEqual({ author_id: OTHER });
      expect(await one(db, "SELECT actor_id, note FROM moderation_action WHERE id = ?", ["m1"])).toEqual({ actor_id: "erased", note: null });
      expect(await one(db, "SELECT actor_id, note FROM moderation_action WHERE id = ?", ["m2"])).toEqual({ actor_id: OTHER, note: "note" });
      const l1 = (await one<{ proposer_id: string; rejected_by: string; approvals: string }>(db, "SELECT proposer_id, rejected_by, approvals FROM lexicon_change WHERE id = ?", ["l1"]))!;
      expect([l1.proposer_id, l1.rejected_by, JSON.parse(l1.approvals)]).toEqual(["erased", "erased", [OTHER, "erased"]]);
      expect(JSON.parse((await one<{ approvals: string }>(db, "SELECT approvals FROM lexicon_change WHERE id = ?", ["l2"]))!.approvals)).toEqual([OTHER]);
      expect(await one(db, "SELECT author_id, decided_by FROM rep_reply WHERE id = ?", ["p1"])).toEqual({ author_id: null, decided_by: null });
      expect(await one(db, "SELECT author_id, decided_by FROM rep_reply WHERE id = ?", ["p2"])).toEqual({ author_id: OTHER, decided_by: OTHER });
      expect(await one(db, "SELECT member_a, member_b, formed_by, status FROM assist_pair WHERE id = ?", ["ap1"])).toEqual({ member_a: "erased", member_b: OTHER, formed_by: "erased", status: "suspended" });
      expect(await one(db, "SELECT member_a, status FROM assist_pair WHERE id = ?", ["ap2"])).toEqual({ member_a: OTHER, status: "active" });
      expect((await db.all<{ call_id: string }>("SELECT call_id FROM ivr_call")).map((r) => r.call_id)).toEqual(["c2"]);
    }
  }));
});
