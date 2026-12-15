import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { CoreStore } from "../../server/data/repos/core";
import { identityMysqlMigrations } from "../../server/data/schema/identity";

/** The request-time part of the identity core on the data layer (S-250): session lookup and sliding refresh, session list and revoke, role reads. SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const at = (n: number): string => `2026-11-28T10:${String(n).padStart(2, "0")}:00.000Z`;

async function seed(db: Db): Promise<void> {
  await db.run("INSERT INTO persons (id, tier, created_at, eligible_from) VALUES ('p1','T1',?,?)", [at(0), at(0)]);
  await db.run("INSERT INTO persons (id, tier, role, created_at, eligible_from) VALUES ('p2','T2','volunteer',?,?)", [at(0), at(0)]);
  await db.run("INSERT INTO persons (id, tier, created_at, eligible_from, deleted_at) VALUES ('p3','T1',?,?,?)", [at(0), at(0), at(1)]);
  const ses = (hash: string, person: string, id: string, created: number, exp: number, seen: number | null, label: string | null) =>
    db.run("INSERT INTO sessions (token_hash, person_id, created_at, expires_at, id, last_seen_at, label) VALUES (?,?,?,?,?,?,?)", [hash, person, at(created), at(exp), id, seen === null ? null : at(seen), label]);
  await ses("h1", "p1", "s1", 2, 40, 2, "Chrome తెలుగు");
  await ses("h2", "p1", "s2", 5, 50, null, null);
  await ses("h3", "p1", "s3", 1, 3, 1, "old");
  await ses("h4", "p3", "s4", 2, 40, 2, null);
  const role = (p: string, r: string, j: string) => db.run("INSERT INTO roles (person_id, role, jurisdiction, department, granted_by, granted_at) VALUES (?,?,?,?,?,?)", [p, r, j, "", "sys", at(1)]);
  await role("p1", "officer", "AP-01"); await role("p1", "officer", "AP-02"); await role("p1", "moderator", ""); await role("p3", "admin", "");
}

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`core request path on ${label} @E2E-261`, { timeout: 60_000 }, () => {
    it("a session token hash finds its live person; a deleted person's session finds nothing", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        expect(await s.authRow("h1")).toEqual({ id: "p1", tier: "T1", exp: at(40), sid: "s1", created: at(2), seen: at(2) });
        expect((await s.authRow("h2"))!.seen).toBeNull();
        expect(await s.authRow("h4")).toBeUndefined();
        expect(await s.authRow("nope")).toBeUndefined();
      } finally { await done(); }
    });
    it("the sliding refresh marks the session seen and only ever pushes the expiry out", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        await s.touch("h1", at(10), at(55));
        expect(await s.authRow("h1")).toMatchObject({ exp: at(55), seen: at(10) });
        await s.touch("h1", at(11), at(20)); // a nearer expiry never pulls it in
        expect(await s.authRow("h1")).toMatchObject({ exp: at(55), seen: at(11) });
        expect(await s.authRow("h2")).toMatchObject({ exp: at(50) });
      } finally { await done(); }
    });
    it("lists only live sessions, newest first, with no token or hash; revoking is per person", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        const l = await s.list("p1", at(10));
        expect(l.map((x) => x.id)).toEqual(["s2", "s1"]);
        expect(Object.keys(l[0]).sort()).toEqual(["created_at", "expires_at", "id", "label", "last_seen_at"]);
        expect(l[1].label).toBe("Chrome తెలుగు");
        expect(await s.revokeOne("p2", "s1")).toBe(false); // not theirs
        expect(await s.revokeOne("p1", "s1")).toBe(true);
        expect(await s.revokeOne("p1", "s1")).toBe(false);
        expect((await s.list("p1", at(10))).map((x) => x.id)).toEqual(["s2"]);
        await s.revokeAll("p1");
        expect(await s.list("p1", at(0))).toEqual([]);
        expect(await s.authRow("h4")).toBeUndefined();
      } finally { await done(); }
    });
    it("authSession answers the session row and the role names in one query, as authRow and roleNames do together", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        await db.run("INSERT INTO sessions (token_hash, person_id, created_at, expires_at, id, last_seen_at, label) VALUES ('hv','p2',?,?,'sv',?,NULL)", [at(1), at(40), at(1)]);
        const s = new CoreStore(db);
        for (const h of ["h1", "h2", "h3", "h4", "hv", "nope"]) {
          const row = await s.authRow(h), got = await s.authSession(h);
          if (!row) { expect(got, h).toBeUndefined(); continue; }
          expect(got, h).toEqual({ ...row, roles: await s.roleNames(row.id) });
        }
        expect((await s.authSession("h1"))!.roles).toEqual(["moderator", "officer"]);
        expect((await s.authSession("hv"))!.roles).toEqual(["volunteer"]); // the flag on the person row
      } finally { await done(); }
    });
    it("role reads: names once each, the volunteer flag counts, any-of checks ignore deleted people and scope", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        expect(await s.roleNames("p1")).toEqual(["moderator", "officer"]);
        expect(await s.roleNames("p2")).toEqual(["volunteer"]);
        expect(await s.roleNames("nobody")).toEqual([]);
        expect(await s.holdsAny("p1", ["admin", "officer"])).toBe(true);
        expect(await s.holdsAny("p1", ["admin"])).toBe(false);
        expect(await s.holdsAny("p1", [])).toBe(false);
        expect(await s.holdsAny("p2", ["volunteer"])).toBe(true);
        expect(await s.holdsAny("p2", ["officer"])).toBe(false);
        expect(await s.holdsAny("p3", ["admin"])).toBe(false); // deleted
      } finally { await done(); }
    });
    it("a new session is found by its token hash, listed without secrets, and a duplicate hash or unknown person is refused", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        await s.addSession({ tokenHash: "nh", personId: "p2", createdIso: at(20), expiresIso: at(50), id: "n1", label: "ఫోన్ 🙂" });
        expect(await s.authRow("nh")).toEqual({ id: "p2", tier: "T2", exp: at(50), sid: "n1", created: at(20), seen: at(20) });
        expect((await s.list("p2", at(21))).map((x) => [x.id, x.label])).toEqual([["n1", "ఫోన్ 🙂"]]);
        await expect(s.addSession({ tokenHash: "nh", personId: "p2", createdIso: at(20), expiresIso: at(50), id: "n2", label: null })).rejects.toMatchObject({ kind: "unique" });
        await expect(s.addSession({ tokenHash: "x1", personId: "p2", createdIso: at(20), expiresIso: at(50), id: "n1", label: null })).rejects.toMatchObject({ kind: "unique" }); // public id is unique too
        expect(await s.revokeOne("p2", "n1")).toBe(true);
        expect(await s.authRow("nh")).toBeUndefined();
      } finally { await done(); }
    });
    it("role checks honour scope, grants list with their details, a repeat grant replaces, and revoking removes every scope", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        const s = new CoreStore(db);
        expect(await s.holds("p1", "officer")).toBe(true);
        expect(await s.holds("p1", "officer", "AP-02")).toBe(true);
        expect(await s.holds("p1", "officer", "AP-09")).toBe(false); // only scoped grants
        expect(await s.holds("p1", "moderator", "AP-09")).toBe(true); // unscoped covers any scope
        expect(await s.holds("p2", "volunteer")).toBe(true); // the flag on the person row
        expect(await s.holds("p3", "admin")).toBe(false); // deleted
        expect((await s.grants("p1")).map((g) => [g.role, g.jurisdiction])).toEqual([["moderator", ""], ["officer", "AP-01"], ["officer", "AP-02"]]);
        await s.grant("p1", "officer", "AP-01", "రోడ్లు", "adm", at(9));
        const g = (await s.grants("p1")).find((x) => x.jurisdiction === "AP-01")!;
        expect(g).toMatchObject({ department: "రోడ్లు", granted_by: "adm", granted_at: at(9) });
        expect((await s.grants("p1")).length).toBe(3); // replaced, not added
        await s.grant("p1", "volunteer", "", "", "adm", at(9));
        expect(await db.get("SELECT role FROM persons WHERE id = 'p1'")).toEqual({ role: "volunteer" });
        await s.revoke("p1", "volunteer");
        expect(await db.get("SELECT role FROM persons WHERE id = 'p1'")).toEqual({ role: "resident" });
        await s.revoke("p1", "officer");
        expect((await s.grants("p1")).map((x) => x.role)).toEqual(["moderator"]);
        expect(await s.adminCount()).toBe(1);
        await s.grant("p2", "admin", "", "", "sys", at(9));
        expect(await s.adminCount()).toBe(2);
        expect(await s.personLive("p1")).toBe(true);
        expect(await s.personLive("p3")).toBe(false);
      } finally { await done(); }
    });
    it("setting a new PIN replaces the salt and hash, removes only the named flag, ignores a deleted person, and rolls back with the rest of a recovery", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        await db.run("UPDATE persons SET flags = ?, pin_salt = 'old', pin_hash = 'oldh' WHERE id = 'p1'", [JSON.stringify(["pin_reset_required", "email_only", "తెలుగు"])]);
        const s = new CoreStore(db);
        await s.setPin("p1", "ns", "nh", "pin_reset_required");
        expect(await db.get("SELECT pin_salt, pin_hash, flags FROM persons WHERE id = 'p1'")).toEqual({ pin_salt: "ns", pin_hash: "nh", flags: JSON.stringify(["email_only", "తెలుగు"]) });
        await s.setPin("p1", "s2", "h2"); // no flag named: flags stay as they are
        expect((await db.get<{ flags: string }>("SELECT flags FROM persons WHERE id = 'p1'"))!.flags).toBe(JSON.stringify(["email_only", "తెలుగు"]));
        await s.setPin("p3", "x", "y", "pin_reset_required"); // deleted person: nothing changes
        expect((await db.get<{ pin_hash: string | null }>("SELECT pin_hash FROM persons WHERE id = 'p3'"))!.pin_hash).toBeNull();
        await db.run("UPDATE persons SET flags = 'not json' WHERE id = 'p2'");
        await s.setPin("p2", "s3", "h3", "pin_reset_required"); // a damaged flags value counts as empty
        expect(await db.get("SELECT pin_hash, flags FROM persons WHERE id = 'p2'")).toEqual({ pin_hash: "h3", flags: "[]" });
        await expect(db.tx(async (t) => { await new CoreStore(t).setPin("p1", "s4", "h4"); await new CoreStore(t).revokeAll("p1"); throw new Error("stop"); })).rejects.toThrow("stop");
        expect((await db.get<{ pin_hash: string }>("SELECT pin_hash FROM persons WHERE id = 'p1'"))!.pin_hash).toBe("h2");
        expect(await s.authRow("h1")).toBeDefined(); // the sessions survived the rollback
      } finally { await done(); }
    });
    it("person reads find live people by id, phone hash (one or several key versions) and e-mail hash, and move one to the current key version", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        await db.run("UPDATE persons SET phone_hash = 'ph-old', phone_enc = 'e1' WHERE id = 'p1'");
        await db.run("UPDATE persons SET phone_hash = 'ph-new', phone_enc = 'e2', email_hash = 'em-old', email_enc = 'ee' WHERE id = 'p2'");
        await db.run("UPDATE persons SET phone_hash = 'ph-new' WHERE id = 'p3'"); // deleted: never found
        const s = new CoreStore(db);
        expect((await s.person("p1"))!.id).toBe("p1");
        expect(await s.person("p3")).toBeUndefined();
        expect(await s.person("nobody")).toBeUndefined();
        expect((await s.onPhoneHash("ph-new")).map((x) => x.id)).toEqual(["p2"]);
        expect((await s.onPhoneHashes(["ph-new", "ph-old"])).map((x) => x.id).sort()).toEqual(["p1", "p2"]);
        expect(await s.onPhoneHashes(["zzz"])).toEqual([]);
        expect((await s.onEmailHashes(["em-new", "em-old"])).map((x) => x.id)).toEqual(["p2"]);
        await s.rehashPhone(["p1"], "ph-new", "e3");
        expect((await s.onPhoneHash("ph-new")).map((x) => x.id)).toEqual(["p1", "p2"]); // oldest first
        expect((await s.person("p1"))!.phone_enc).toBe("e3");
        await s.rehashEmail("p2", "em-new", "ee2");
        expect((await s.onEmailHashes(["em-new"])).map((x) => [x.id, x.email_enc])).toEqual([["p2", "ee2"]]);
      } finally { await done(); }
    });
    it("erasure wipes the person row, consents, sessions and roles of one person only, in one transaction, and queues the cross-store work", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        await db.run("UPDATE persons SET phone_hash = 'ph', phone_enc = 'pe', pin_salt = 's', pin_hash = 'h', label = 'తెలుగు', flags = '[\"x\"]', tier = 'T2', org = 'o', residence_enc = 'r', residence_unit = 'u', last_active_at = ? WHERE id = 'p2'", [at(1)]);
        const s = new CoreStore(db);
        await s.addConsent("c1", "p1", "signup", "v1", at(1)); await s.addConsent("c2", "p2", "signup", "v1", at(1));
        await db.tx(async (t) => {
          const st = new CoreStore(t);
          await st.eraseRoles("p1");
          await st.erasePerson("p1", at(20));
          await st.enqueueErasure("o1", "p1", JSON.stringify(["pseud-1"]), at(20));
        });
        expect(await s.roleNames("p1")).toEqual([]);
        expect(await db.get("SELECT 1 AS x FROM sessions WHERE person_id = 'p1'")).toBeUndefined();
        expect(await db.get("SELECT 1 AS x FROM consents WHERE person_id = 'p1'")).toBeUndefined();
        expect(await s.person("p1")).toBeUndefined(); // deleted
        expect(await db.get("SELECT deleted_at, tier, role FROM persons WHERE id = 'p1'")).toEqual({ deleted_at: at(20), tier: "T0", role: "resident" });
        expect(await db.get("SELECT person_id, subjects FROM erasure_outbox WHERE id = 'o1'")).toEqual({ person_id: "p1", subjects: '["pseud-1"]' });
        expect(await db.get("SELECT 1 AS x FROM consents WHERE person_id = 'p2'")).toBeDefined(); // others untouched
        expect((await s.roleNames("p2"))).toEqual(["volunteer"]);
        expect(await s.authRow("h1")).toBeUndefined();
        await expect(db.tx(async (t) => { await new CoreStore(t).erasePerson("p2", at(21)); throw new Error("stop"); })).rejects.toThrow("stop");
        expect(await db.get("SELECT phone_hash, label, tier FROM persons WHERE id = 'p2'")).toEqual({ phone_hash: "ph", label: "తెలుగు", tier: "T2" });
      } finally { await done(); }
    });
    it("retention: expired sessions go, candidates carry the anchor dates, and clearing keeps the account and its phone hash", async () => {
      const { db, done } = await make();
      try {
        await seed(db);
        await db.run("UPDATE persons SET phone_hash = 'ph1', phone_enc = 'e1', residence_enc = 'r1', residence_unit = 'u1', residence_declared_at = ?, last_active_at = ? WHERE id = 'p1'", [at(3), at(4)]);
        await db.run("UPDATE persons SET phone_hash = 'ph2', phone_enc = 'e2' WHERE id = 'p2'");
        await db.run("UPDATE persons SET phone_enc = 'e3' WHERE id = 'p3'"); // deleted: never a candidate
        const s = new CoreStore(db);
        expect(await s.purgeSessions(at(10))).toBe(1); // s3 expired at 3; others live
        expect(await s.purgeSessions(at(10))).toBe(0);
        const c = await s.retentionCandidates();
        expect(c.map((x) => x.id).sort()).toEqual(["p1", "p2"]);
        const p1 = c.find((x) => x.id === "p1")!;
        expect(p1).toMatchObject({ created_at: at(0), last_active_at: at(4), res_at: at(3), has_phone: true, has_res: true, closed_at: null });
        expect(c.find((x) => x.id === "p2")).toMatchObject({ has_phone: true, has_res: false });
        expect(await s.clearResidence("p1")).toBe(1);
        expect(await s.clearPhoneCopy("p1", at(30))).toBe(1);
        expect(await db.get("SELECT phone_hash, phone_enc, residence_enc, residence_unit, phone_purged_at FROM persons WHERE id = 'p1'")).toEqual({ phone_hash: "ph1", phone_enc: null, residence_enc: null, residence_unit: null, phone_purged_at: at(30) });
        expect((await s.retentionCandidates()).map((x) => x.id)).toEqual(["p2"]);
      } finally { await done(); }
    });
    it("sign-up writes the account, the activity time and the consent together; an e-mail address is unique; Telugu labels survive", async () => {
      const { db, done } = await make();
      try {
        const s = new CoreStore(db);
        const base = { phone_hash: null, phone_enc: null, email_hash: null, email_enc: null, pin_salt: "s", pin_hash: "h", label: "తెలుగు 🙂", flags: "[]", created_at: at(1), eligible_from: at(30) };
        await db.tx(async (t) => {
          const st = new CoreStore(t);
          await st.insertPerson({ ...base, id: "n1", phone_hash: "ph1", phone_enc: "pe1" });
          await st.touchActive("n1", at(2));
          await st.addConsent("c1", "n1", "signup", "v1", at(2));
        });
        const p = await db.get<Record<string, unknown>>("SELECT tier, phone_hash, email_hash, label, flags, last_active_at, eligible_from FROM persons WHERE id = 'n1'");
        expect(p).toEqual({ tier: "T0", phone_hash: "ph1", email_hash: null, label: base.label, flags: "[]", last_active_at: at(2), eligible_from: at(30) });
        expect(await db.get("SELECT person_id, purpose, version FROM consents WHERE id = 'c1'")).toEqual({ person_id: "n1", purpose: "signup", version: "v1" });
        // all or nothing: a duplicate e-mail address rolls the whole sign-up back, consent included
        await s.insertPerson({ ...base, id: "e1", email_hash: "eh", email_enc: "ee" });
        await expect(db.tx(async (t) => {
          const st = new CoreStore(t);
          await st.insertPerson({ ...base, id: "e2", email_hash: "eh", email_enc: "ee" });
          await st.addConsent("c2", "e2", "signup", "v1", at(3));
        })).rejects.toMatchObject({ kind: "unique" });
        expect(await db.get("SELECT 1 AS x FROM persons WHERE id = 'e2'")).toBeUndefined();
        expect(await db.get("SELECT 1 AS x FROM consents WHERE id = 'c2'")).toBeUndefined();
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = identitySqliteObjects().filter((x) => ["persons", "sessions", "roles", "consents", "erasure_outbox", "has_responded", "survey_closures"].includes(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_co_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, identityMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
