import { describe, expect, it } from "vitest";
import { CoreStore } from "../../server/data/repos/core";
import { IdentityStore } from "../../server/data/repos/identity";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/** Residence, attestation, phone upgrade and turnout marks on the data layer (S-250): SQLite always, MySQL 8.4 with MYSQL_TEST_URL. */
const at = (h: number): string => new Date(Date.UTC(2026, 11, 5, h)).toISOString();

async function person(db: TestDb["db"], id: string, phone: string | null, org: string | null = null): Promise<void> {
  await db.run("INSERT INTO persons (id, phone_hash, tier, role, flags, org, created_at, eligible_from, last_active_at) VALUES (?,?,'T0','citizen','[]',?,?,?,?)", [id, phone, org, at(0), at(0), at(0)]);
}

function suite(label: string, make: () => Promise<TestDb>): void {
  describe(`account and attestation records on ${label} (S-250) @E2E-308`, { timeout: 120_000 }, () => {
    it("declaring a residence moves the person to T1, and earlier confirmations can be dropped with it", async () => {
      const { db, done } = await make();
      try {
        await person(db, "s", "ph-s"); await person(db, "a", "ph-a", "org-a"); await person(db, "b", null, "org-b");
        const core = new CoreStore(db), marks = new IdentityStore(db);
        await core.declareResidence("s", "enc-1", "unit-1", at(1));
        expect(await core.person("s")).toMatchObject({ tier: "T1", residence_enc: "enc-1", residence_unit: "unit-1", residence_declared_at: at(1) });
        await marks.addAttestation("at1", "s", "a", at(2));
        await marks.addAttestation("at2", "s", "b", at(3));
        await db.tx((t) => new CoreStore(t).raiseToT2("s"));
        expect((await core.person("s"))!.tier).toBe("T2");
        expect((await marks.attestorsOf("s")).sort((x, y) => x.aid.localeCompare(y.aid))).toEqual([{ aid: "a", ph: "ph-a", org: "org-a" }, { aid: "b", ph: null, org: "org-b" }]);
        expect(await marks.attestationsGivenSince("a", at(0))).toBe(1);
        expect(await marks.attestationsGivenSince("a", at(3))).toBe(0);
        await marks.dropAttestationsAbout("s");
        expect(await marks.attestorsOf("s")).toEqual([]);
      } finally { await done(); }
    });

    it("a person is found by label (live only) and can be moved back in time for seeds", async () => {
      const { db, done } = await make();
      try {
        await person(db, "d", null); await person(db, "e", null);
        await db.run("UPDATE persons SET label = ? WHERE id = ?", ["demo:x", "d"]);
        await db.run("UPDATE persons SET label = ?, deleted_at = ? WHERE id = ?", ["demo:gone", at(1), "e"]);
        const core = new CoreStore(db);
        expect(await core.idByLabel("demo:x")).toBe("d");
        expect(await core.idByLabel("demo:gone")).toBeUndefined();
        expect(await core.idByLabel("demo:none")).toBeUndefined();
        await core.backdate("d", at(2), at(3));
        expect(await core.person("d")).toMatchObject({ created_at: at(2), eligible_from: at(3) });
      } finally { await done(); }
    });

    it("the enroller is the latest activated enrolment, and a locked person is only a live one", async () => {
      const { db, done } = await make();
      try {
        await person(db, "s", "ph-s"); await person(db, "v", "ph-v", "org-v");
        const marks = new IdentityStore(db);
        expect(await marks.enrolledBy("s")).toBeUndefined();
        await db.run("INSERT INTO enrolments (id, volunteer_id, context_kind, context_ref, person_id, notice_version, status, created_at, expires_at) VALUES ('e1','v','shg','x','s','v1','activated',?,?)", [at(1), at(9)]);
        expect(await marks.enrolledBy("s")).toEqual({ vid: "v", org: "org-v" });
        expect(await db.tx((t) => new CoreStore(t).lockPerson("s"))).toMatchObject({ id: "s" });
        await db.run("UPDATE persons SET deleted_at = ? WHERE id = 's'", [at(2)]);
        expect(await db.tx((t) => new CoreStore(t).lockPerson("s"))).toBeUndefined();
      } finally { await done(); }
    });

    it("reads the officer claim that scope grants also look at", async () => {
      const { db, done } = await make();
      try {
        await db.run("INSERT INTO officer_role (person_id, role, department, jurisdiction_lgd, label) VALUES (?,?,?,?,?)", ["o", "officer", "water", null, "water@any"]);
        const core = new CoreStore(db);
        expect(await core.legacyOfficerClaim("o", "officer")).toEqual({ department: "water", jurisdiction_lgd: null });
        expect(await core.legacyOfficerClaim("o", "moderator")).toBeUndefined();
      } finally { await done(); }
    });

    it("a phone is added only to an account without one", async () => {
      const { db, done } = await make();
      try {
        await person(db, "e", null); await person(db, "p", "ph-p");
        const core = new CoreStore(db);
        expect(await core.addPhone("p", "ph-new", "enc", "[]")).toBe(false);
        expect(await core.addPhone("e", "ph-e", "enc", '["voip_risk"]')).toBe(true);
        expect(await core.person("e")).toMatchObject({ phone_hash: "ph-e", flags: '["voip_risk"]' });
        expect((await core.person("p"))!.phone_hash).toBe("ph-p");
      } finally { await done(); }
    });

    it("a turnout mark is stored once with its first time; the closing date of a survey can be corrected", async () => {
      const { db, done } = await make();
      try {
        const marks = new IdentityStore(db);
        await Promise.all([1, 2, 3].map((h) => marks.addResponded("p", "s1", at(h))));
        await marks.addResponded("p", "s1", at(9));
        expect(await db.all("SELECT * FROM has_responded")).toHaveLength(1);
        expect(await marks.responded("p", "s1")).toBe(true);
        expect(await marks.responded("p", "s2")).toBe(false);
        await marks.setSurveyClosed("s1", at(4));
        await marks.setSurveyClosed("s1", at(5));
        expect(await db.all("SELECT survey_id, closed_at FROM survey_closures")).toEqual([{ survey_id: "s1", closed_at: at(5) }]);
      } finally { await done(); }
    });
  });
}

suite("SQLite", sqliteIdentity);
const url = process.env.MYSQL_TEST_URL;
if (url) suite("MySQL", () => mysqlIdentity(url));
