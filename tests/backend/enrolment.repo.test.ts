import { describe, expect, it } from "vitest";
import { CoreStore } from "../../server/data/repos/core";
import { EnrolmentStore, type NewEnrolment } from "../../server/data/repos/enrolment";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/** Volunteer enrolment and re-check tasks on the data layer (S-250): SQLite always, MySQL 8.4 with MYSQL_TEST_URL. */
const at = (h: number): string => new Date(Date.UTC(2026, 11, 5, h)).toISOString();
const FLAG = "pending_activation";

async function enrol(s: EnrolmentStore, n: number, o: Partial<NewEnrolment> = {}): Promise<void> {
  await s.addPendingPerson({ id: "p" + n, phone_hash: "ph" + n, phone_enc: "enc", label: "లక్ష్మి", flags: JSON.stringify([FLAG, "voip_risk"]), created_at: at(0), eligible_from: at(1) });
  await s.addEnrolment({ id: "e" + n, volunteer_id: "vol", context_kind: "shg", context_ref: "shg-1", label: null, person_id: "p" + n, code_hash: "code" + n, notice_version: "v1", created_at: at(n), expires_at: at(20), ...o });
}

function suite(label: string, make: () => Promise<TestDb>): void {
  describe(`enrolment repository on ${label} (S-250) @E2E-307`, { timeout: 120_000 }, () => {
    it("a pending enrolment is found by its code until it expires; activation spends the code once and drops only the pending flag", async () => {
      const { db, done } = await make();
      try {
        const s = new EnrolmentStore(db);
        await enrol(s, 1);
        expect(await s.pendingByCode("code1", at(2))).toMatchObject({ id: "e1", status: "pending", person_id: "p1" });
        expect(await s.pendingByCode("code1", at(20))).toBeUndefined();
        expect(await s.pendingByCode("nope", at(2))).toBeUndefined();
        const spent = await Promise.all([1, 2, 3].map(() => db.tx(async (t) => {
          const x = new EnrolmentStore(t);
          if (!(await x.markActivated("e1", at(3)))) return false;
          await new CoreStore(t).setPin("p1", "salt", "hash", FLAG);
          await x.startAccount("p1", at(10), at(3));
          return true;
        })));
        expect(spent.filter(Boolean)).toHaveLength(1);
        const p = (await new CoreStore(db).person("p1"))!;
        expect(p).toMatchObject({ pin_hash: "hash", eligible_from: at(10), last_active_at: at(3), label: "లక్ష్మి" });
        expect(JSON.parse(p.flags)).toEqual(["voip_risk"]);
        expect(await s.pendingByCode("code1", at(2))).toBeUndefined();
        expect(await s.contextOf("p1")).toMatchObject({ id: "e1", volunteer_id: "vol", status: "activated" });
      } finally { await done(); }
    });

    it("ending a pending enrolment removes the pending account and its code; an activated one is left alone", async () => {
      const { db, done } = await make();
      try {
        const s = new EnrolmentStore(db);
        await enrol(s, 1); await enrol(s, 2, { expires_at: at(4) }); await enrol(s, 3);
        await db.run("INSERT INTO otps (phone_hash, purpose, code_hash, expires_at, attempts) VALUES ('ph2','enrol','c',?,0)", [at(9)]);
        expect(await s.overdue(at(4))).toEqual(["e2"]);
        expect(await db.tx((t) => new EnrolmentStore(t).end("e2", "expired", FLAG))).toBe(true);
        expect(await db.tx((t) => new EnrolmentStore(t).end("e2", "expired", FLAG))).toBe(false);
        expect(await new CoreStore(db).person("p2")).toBeUndefined();
        expect(await db.all("SELECT * FROM otps")).toEqual([]);
        expect(await db.get("SELECT status, person_id, code_hash FROM enrolments WHERE id = 'e2'")).toEqual({ status: "expired", person_id: null, code_hash: null });
        expect(await s.ownPending("someone", "e1")).toBeUndefined();
        expect(await s.ownPending("vol", "e1")).toEqual({ id: "e1" });
        await s.markActivated("e3", at(3));
        expect(await db.tx((t) => new EnrolmentStore(t).end("e3", "cancelled", FLAG))).toBe(false);
        expect(await new CoreStore(db).person("p3")).toBeTruthy();
        await db.tx((t) => new EnrolmentStore(t).withdraw("e1", "p1"));
        expect((await s.ofVolunteer("vol")).map((e) => e.id)).toEqual(["e3", "e2"]);
      } finally { await done(); }
    });

    it("each enrolment is drawn once, gets at most one task, and a task is answered or expired once", async () => {
      const { db, done } = await make();
      try {
        const s = new EnrolmentStore(db);
        for (const n of [1, 2]) { await enrol(s, n); await s.markActivated("e" + n, at(3)); }
        expect((await s.unsampled(at(0))).map((c) => c.id)).toEqual(["e1", "e2"]);
        expect(await s.decideDraw("e1", "requested", at(4))).toBe(true);
        expect(await s.decideDraw("e1", "not_sampled", at(4))).toBe(false);
        expect(await s.decideDraw("e2", "requested", at(4))).toBe(true);
        expect(await s.unsampled(at(0))).toEqual([]);
        expect(await s.addTask("t1", "e1", at(4), at(9))).toBe(true);
        expect(await s.addTask("t1b", "e1", at(4), at(9))).toBe(false);
        expect(await s.addTask("t2", "e2", at(5), at(6))).toBe(true);
        expect((await s.openTasks()).map((t) => [t.id, t.label, t.village])).toEqual([["t2", "లక్ష్మి", null], ["t1", "లక్ష్మి", null]]);
        expect(await s.overdueTasks(at(6))).toEqual([{ id: "t2", enrolment_id: "e2" }]);
        expect(await db.tx((t) => new EnrolmentStore(t).expireTask("t2", "e2", at(6)))).toBe(true);
        expect(await db.tx((t) => new EnrolmentStore(t).expireTask("t2", "e2", at(6)))).toBe(false);
        expect(await s.requested("e2")).toBeUndefined();
        const answers = await Promise.all(["a", "b"].map((who) => s.answerTask("t1", "disputed", who, at(7))));
        expect(answers.filter(Boolean)).toHaveLength(1);
        expect(await s.task("t1")).toMatchObject({ status: "disputed" });
        expect(await s.requested("e1")).toEqual({ volunteer_id: "vol" });
        await s.setRecheck("e1", "disputed", at(7));
        expect(await s.enroller("e1")).toEqual({ vid: "vol", pid: "p1", org: null });
        await s.eraseRechecksOf("p1");
        expect(await s.task("t1")).toBeUndefined();
      } finally { await done(); }
    });

    it("attestation candidates: residents at T1 only, never pending, same-SIM, own enrolees or already attested", async () => {
      const { db, done } = await make();
      try {
        const person = (id: string, tier: string, phone: string | null, flags: string, declared: string | null) =>
          db.run("INSERT INTO persons (id, tier, phone_hash, flags, residence_declared_at, residence_unit, created_at, eligible_from) VALUES (?,?,?,?,?,'V1',?,?)", [id, tier, phone, flags, declared, at(0), at(0)]);
        await person("ok", "T1", "other", "[]", at(2));
        await person("nophone", "T1", null, "[]", at(1));
        await person("samesim", "T1", "volsim", "[]", at(1));
        await person("t2", "T2", "a", "[]", at(1));
        await person("pending", "T1", "b", JSON.stringify([FLAG]), at(1));
        await person("undeclared", "T1", "c", "[]", null);
        await person("mine", "T1", "d", "[]", at(1));
        await person("done", "T1", "e", "[]", at(1));
        await person("vol", "T1", "volsim", "[]", at(1));
        const s = new EnrolmentStore(db);
        await s.addEnrolment({ id: "x", volunteer_id: "vol", context_kind: "shg", context_ref: null, label: null, person_id: "mine", code_hash: "h", notice_version: "v1", created_at: at(1), expires_at: at(2) });
        await s.markActivated("x", at(1));
        await db.run("INSERT INTO attestations (id, subject_id, attestor_id, ts) VALUES ('a','done','vol',?)", [at(1)]);
        expect((await s.attestCandidates("vol", "volsim", FLAG, 50)).map((r) => r.person_id)).toEqual(["nophone", "ok"]);
        expect((await s.attestCandidates("vol", null, FLAG, 1)).map((r) => r.person_id)).toHaveLength(1);
      } finally { await done(); }
    });
  });
}

suite("SQLite", sqliteIdentity);
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) suite("MySQL 8.4", () => mysqlIdentity(URL_));
