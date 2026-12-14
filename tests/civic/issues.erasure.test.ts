import { afterAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STORE_NAMES, createSessionAsync, grantRoleAsync as grantCoreRole, migrate, resetDbForTests, type StoreName, auditAsync, verifyAuditChainAsync } from "../../server/civic/core";
import { pseudonymsOfAsync, reporterPseudonym } from "../../server/civic/core/pseudonyms";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import { appeal, clock, grantRoleAsync, meToo, moderate, rebuttal, reportIssue, transition } from "../../server/civic/issues/service";
import { proposeChange, reviewChange } from "../../server/civic/issues/curation";
import { resetLexiconCache } from "../../server/civic/issues/moderation";
import { setMediaScanner, storeMedia } from "../../server/civic/issues/media";
import { callStore } from "../../server/civic/channels/callstore";
import { createPair, recordIssue, submitRecheck, requestSwitch } from "../../server/civic/assisted";
import { MockGrievanceAdapter, forwardToGrievance, postReply, setGrievanceAdapter } from "../../server/civic/representatives";
import { auditDb, identityDb, issuesDb } from "../../server/civic/core/asyncBridge";
import { columns, countContaining, tableNames } from "./mysqlapp/tables";
import { otherStoreDb } from "../../server/civic/core/asyncBridge";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "civic-erase-"));
process.env.CIVIC_MEDIA_DIR = path.join(tmp, "media");
process.env.CIVIC_LEXICON_FILE = path.join(tmp, "lexicon.json");
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const T0 = new Date("2026-03-01T10:00:00Z");
const PHONE = "+919876522222";
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0"), Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]), Buffer.alloc(30, 5), Buffer.from([0xff, 0xd9])]);

beforeEach(async () => {
  fs.copyFileSync(path.resolve("data/civic/moderation-lexicon.json"), process.env.CIVIC_LEXICON_FILE!);
  resetLexiconCache(); setMediaScanner(null);
  resetDbForTests(); migrate(); await loadDemoGeoAsync();
  clock.now = () => T0;
});

/** Every (table, column) of the given stores (default: all four) whose text value contains the needle. */
async function scanAll(needle: string, stores: StoreName[] = STORE_NAMES): Promise<string[]> {
  const hits: string[] = [];
  for (const store of stores) {
    const d = store === "identity" ? identityDb() : otherStoreDb(store);
    for (const name of await tableNames(d)) {
      for (const col of await columns(d, name)) {
        if (await countContaining(d, name, col.name, needle)) hits.push(`${name}.${col.name}`);
      }
    }
  }
  return hits;
}
const tablesWith = async (needle: string, stores?: StoreName[]) => new Set((await scanAll(needle, stores)).map((h) => h.split(".")[0]));
const tablesWithAny = async (needles: string[], stores?: StoreName[]) => new Set((await Promise.all(needles.map(async (n) => [...await tablesWith(n, stores)]))).flat());

describe("erasure completeness (S-143)", () => {
  it("@E2E-158 dump-all-tables: after account deletion (async erasure) no table or column holds the person id or phone hash", async () => {
    const victim = await createPersonAsync({ phone: PHONE, pin: "4821", consentVersion: "v1" });
    const id = victim.id;
    const phoneHash = (await identityDb().get("SELECT phone_hash FROM persons WHERE id=?", [id]) as { phone_hash: string }).phone_hash;
    expect(phoneHash).toBeTruthy();
    await identityDb().run("UPDATE persons SET residence_unit=?, residence_declared_at=? WHERE id=?", ["DEMO-V-KLR", T0.toISOString(), id]);
    await createSessionAsync(id);
    await createPersonAsync({ phone: "+919876533333", pin: "4821", consentVersion: "v1" });
    const bystander = "bystander";

    // -- the person's data in every issue table --
    await grantRoleAsync(id, "officer", "Rural Water Supply", "DEMO-M-KLP", "RWS victim");
    await grantRoleAsync(id, "moderator", null, null, "Mod victim");
    await grantRoleAsync("mod-2", "moderator", null, null, "Mod 2");
    await grantRoleAsync("off-2", "officer", "Roads and Buildings", "DEMO-M-KLP", "R&B 2");

    const photo = await storeMedia(id, jpeg, "image/jpeg", T0);                                    // issue_media
    const mine = await reportIssue(id, { category: "water", village_lgd: "DEMO-V-KLR", description_en: "No drinking water supply here", photo_ref: photo.ref, lat: 16.2401, lon: 80.1502 }, T0); // issue.reporter_id, gps_enc
    const held = await reportIssue(id, { category: "health", village_lgd: "DEMO-V-KLR", description_en: "Mr Ramesh Kumar took a bribe" }, T0);
    expect(held.held).toBe(true);
    await appeal(held.id, id, "this is about a post, not a person", T0);                                   // issue_appeal
    const road = await reportIssue(bystander, { category: "roads", village_lgd: "DEMO-V-KLR", description_en: "Pothole outside the school" }, T0);
    await meToo(road.id, id, T0);                                                                          // issue_me_too
    for (const to of ["Verified", "Assigned", "Resolved"]) await transition(road.id, "off-2", { to }, T0);
    expect((await issuesDb().get("SELECT COUNT(*) c FROM issue_sample WHERE person_id=?", [reporterPseudonym(road.id, id)]) as { c: number }).c).toBe(1); // issue_sample (the sample draws from supporters)
    await rebuttal(road.id, id, "We are on it", T0);                                                       // officer_rebuttal.author_id
    const other = await reportIssue(bystander, { category: "electricity", village_lgd: "DEMO-V-KLR", description_en: "Transformer sparking nightly" }, T0);
    // a held issue by someone else, approved by the victim as moderator -> moderation_action
    const heldOther = await reportIssue(bystander, { category: "agriculture", village_lgd: "DEMO-V-KLR", description_en: "Mrs Lakshmi Devi sells bad seed" }, T0);
    expect(heldOther.held).toBe(true);
    await moderate(heldOther.id, id, "approve", T0, "false positive");
    // lexicon proposals: victim approves one, proposes one, rejects one -> lexicon_change
    const p1 = await proposeChange("mod-2", { op: "add", list: "abuse.en", term: "zorbleflax" }, T0);
    await reviewChange(id, p1.id, "approve", T0);
    await proposeChange(id, { op: "add", list: "abuse.en", term: "quibblewump" }, T0);
    const p3 = await proposeChange("mod-2", { op: "add", list: "abuse.en", term: "frobnitz" }, T0);
    await reviewChange(id, p3.id, "reject", T0);
    // IVR call state naming the person (and a shared-SIM neighbour)
    await callStore.put({ callId: "call-erase-1", phone: "9876522222", state: "pin", createdAt: Date.now(), turns: 1, adults: [id, "someone-else"], personId: id, needsPin: true });
    // S-145: the victim is also a representative who replied on an issue and forwarded it to the (mock) grievance system
    await grantCoreRole("system", id, "politician", "DEMO-C-TNL");
    await postReply(id, other.id, { text: "We have asked the department to look into the transformer problem this week." }, T0);   // rep_reply.author_id
    setGrievanceAdapter(new MockGrievanceAdapter());
    await forwardToGrievance(id, other.id, T0);                                                                              // grievance_link.requested_by
    setGrievanceAdapter(null);
    // S-49 assisted participation: the victim is a coordinator who formed a pair, one of its two assistants, a reviewer and an admin who asked for the kill switch
    const mate = await createPersonAsync({ phone: "+919876544455", pin: "4821", consentVersion: "v1" }), partner = await createPersonAsync({ phone: "+919876544456", pin: "4821", consentVersion: "v1" });
    for (const p of [mate, partner]) await grantCoreRole("system", p.id, "volunteer");
    await grantCoreRole("system", id, "assist_coordinator", ""); await grantCoreRole("system", id, "assist_reviewer", ""); await grantCoreRole("system", id, "volunteer", "");
    await createPair(id, { village_lgd: "DEMO-V-KLR", member_a: mate.id, member_b: partner.id }, T0);                  // assist_pair.formed_by
    const coord2 = await createPersonAsync({ phone: "+919876544458", pin: "4821", consentVersion: "v1" }), mate2 = await createPersonAsync({ phone: "+919876544457", pin: "4821", consentVersion: "v1" });
    await grantCoreRole("system", coord2.id, "assist_coordinator", ""); await grantCoreRole("system", mate2.id, "volunteer", "");
    await createPair(coord2.id, { village_lgd: "DEMO-V-ANM", member_a: id, member_b: mate2.id }, T0);                                  // assist_pair.member_a
    const ticks = { adult: true, explained: true, willing_self: true, deletion_known: true };
    await recordIssue(id, mate2.id, { category: "roads", description_en: "Culvert near the market is broken", adult_attested: true, consent_a: { adult: true, explained: true, willing_self: true, deletion_known: true }, consent_b: { adult: true, explained: true, willing_self: true, deletion_known: true } }, T0); // assisted_record.consent_by_a
    const rec = await recordIssue(mate.id, partner.id, { category: "water", description_en: "Hand pump stopped working near the school", adult_attested: true, consent_a: ticks, consent_b: ticks }, T0);
    await submitRecheck(id, rec.id, "confirmed", "checked by phone", T0);                                                              // assist_recheck.reviewer_id
    await requestSwitch(id, "disable", "test the pause", T0);                                                                          // assisted_switch_request.requested_by
    await auditAsync(id, "custom.action", `person:${id}`, { note: "x" });
    void mine; void other;

    // every issue-related table that can hold a person must contain the person before deletion (guards against new, unhooked tables)
    // S-74: the issues store holds NO person id, only keyed pseudonyms; the identity store keeps the roles and the encrypted way back.
    expect((await scanAll(id, ["issues", "audit", "survey"])).filter((h) => !h.startsWith("audit_log.")), "issues/survey stores must not contain the person id").toEqual([]);
    expect(await tablesWith(id, ["identity"])).toContain("officer_role");
    const pseudonyms = await pseudonymsOfAsync(id);
    expect(pseudonyms.length).toBeGreaterThan(4);
    const before = await tablesWithAny(pseudonyms, ["issues"]);
    const personTables = ["issue", "issue_me_too", "issue_sample", "issue_appeal", "issue_media", "officer_rebuttal", "moderation_action", "lexicon_change", "ivr_call", "rep_reply", "grievance_link", "assist_pair", "assisted_record", "assist_recheck", "assisted_switch_request"];
    for (const t of personTables) expect(before, `table ${t} should hold a pseudonym of the person before erasure`).toContain(t);
    const issueTables = await tableNames(issuesDb());
    for (const t of issueTables) if (!["issue_event", "migrations", "admin_unit", "hamlet", "village_constituency", "eci_budget_line" /* election budget lines: scope, label and amounts, no person */, "eci_requirement", "eci_schedule_item", "eci_stream", "eci_stream_log" /* the writer link of the log is unlinked by issues.eci_log, tested in eci.test.ts */, "read_heartbeat" /* one row: a number and the database clock, no person */].includes(t)) expect(personTables, `new table ${t} needs a row in this test and an erasure hook`).toContain(t);
    const mediaFiles = fs.readdirSync(process.env.CIVIC_MEDIA_DIR!).filter((f) => f !== ".gitignore");
    expect(mediaFiles).toHaveLength(1);

    // -- delete the account --
    const out = await deleteAccountAsync(id);
    for (const h of ["issue_media", "issues.reporter", "issues.me_too", "issues.samples", "issues.appeals", "issues.officer", "issues.moderation", "issues.rep_reply", "channels.ivr_call", "assisted.pseudonyms"]) expect(out.hooks).toContain(h);

    // -- dump every table and column --
    const leaks: Record<string, string[]> = {};
    expect(await identityDb().all("SELECT person_id, last_error, attempts FROM erasure_outbox")).toEqual([]); // the cross-store step completed
    expect(await identityDb().get("SELECT COUNT(*) c FROM issue_links WHERE person_id=?", [id])).toMatchObject({ c: 0 });
    for (const ps of pseudonyms) expect(await scanAll(ps), `pseudonym ${ps.slice(0, 8)} must be gone from every store`).toEqual([]);
    for (const [label, needle] of [["person id", id], ["phone hash", phoneHash], ["phone number", "9876522222"], ["phone e164", PHONE]] as const) {
      const hits = (await scanAll(needle)).filter((h) => !(label === "person id" && h === "persons.id")); // the tombstone row keeps its id
      if (hits.length) leaks[label] = hits;
    }
    expect(leaks).toEqual({});
    const tomb = await identityDb().get("SELECT * FROM persons WHERE id=?", [id]) as Record<string, unknown>;
    expect(tomb).toMatchObject({ phone_hash: null, phone_enc: null, pin_hash: null, residence_unit: null, label: null });
    expect(tomb.deleted_at).toBeTruthy();
    expect(fs.readdirSync(process.env.CIVIC_MEDIA_DIR!).filter((f) => f !== ".gitignore")).toEqual([]);

    // what must survive: the public record and counts, without the link
    expect(await issuesDb().get("SELECT COUNT(*) c FROM issue_me_too WHERE issue_id=?", [road.id])).toMatchObject({ c: 2 }); // bystander (reporter) + the erased supporter, pseudonymised
    expect(await issuesDb().get("SELECT reporter_id, gps_enc FROM issue WHERE id=?", [mine.id])).toMatchObject({ reporter_id: "erased", gps_enc: null });
    expect(await issuesDb().get("SELECT COUNT(*) c FROM issue_appeal")).toMatchObject({ c: 1 });
    expect(await issuesDb().get("SELECT author_id FROM officer_rebuttal WHERE issue_id=?", [road.id])).toMatchObject({ author_id: null });
    expect(await issuesDb().get("SELECT COUNT(*) c FROM lexicon_change")).toMatchObject({ c: 3 });

    // the audit log keeps redacted rows with digests only, and the chain still verifies
    const rows = await auditDb().all("SELECT * FROM audit_log WHERE redacted=1") as any[];
    expect(rows.length).toBeGreaterThan(5);
    for (const r of rows) { expect(r.actor).toBe("[redacted]"); expect(r.actor_d).toMatch(/^[0-9a-f]{64}$/); expect(r.meta).toBe("{}"); }
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });

  it("@E2E-158 erasing one person leaves other people's rows alone", async () => {
    const a = await createPersonAsync({ phone: "+919876544441", pin: "4821", consentVersion: "v1" });
    const b = await createPersonAsync({ phone: "+919876544442", pin: "4821", consentVersion: "v1" });
    for (const p of [a, b]) await identityDb().run("UPDATE persons SET residence_unit='DEMO-V-KLR', residence_declared_at=? WHERE id=?", [T0.toISOString(), p.id]);
    const ia = await reportIssue(a.id, { category: "water", village_lgd: "DEMO-V-KLR", description_en: "No drinking water supply here" }, T0);
    const ib = await reportIssue(b.id, { category: "roads", village_lgd: "DEMO-V-KLR", description_en: "Pothole outside the school" }, T0);
    await meToo(ib.id, a.id, T0);
    await deleteAccountAsync(a.id);
    expect(await issuesDb().get("SELECT reporter_id FROM issue WHERE id=?", [ib.id])).toMatchObject({ reporter_id: reporterPseudonym(ib.id, b.id) });
    expect(await issuesDb().get("SELECT reporter_id FROM issue WHERE id=?", [ia.id])).toMatchObject({ reporter_id: "erased" });
    expect(await tablesWithAny(await pseudonymsOfAsync(b.id), ["issues"])).toContain("issue");
    expect((await tablesWith(b.id, ["issues"])).size).toBe(0); // and still no person id in the issues store
  });
});
