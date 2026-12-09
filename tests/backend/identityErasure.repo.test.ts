import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb, identityErasureHookNames, migrate as migrateCivic, resetDbForTests, runIdentityErasureHooksAsync } from "../../server/civic/core";
import { MysqlDb, SqliteDb, migrate, parseMysqlUrl, type Db } from "../../server/data";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import "../../server/civic/households/routes";
import "../../server/civic/identity/enrolment";
import "../../server/civic/identity/service";
import "../../server/civic/issues/service";
import "../../server/civic/surveys/credential";

/**
 * S-250: the identity-side erasure hooks of the identity, households and core modules, on the data layer. Seeded rows are erased on SQLite and
 * on MySQL 8.4, and what remains must be exactly the rows written out in seedRemaining.
 */
const TABLES = ["hh_household", "hh_member", "hh_invite", "hh_transfer", "has_responded", "attestations", "enrolments", "enrolment_rechecks", "roles", "pin_failures", "issue_links", "officer_role", "cred_idem"];
const at = "2026-12-05T10:00:00.000Z";
const T = 1_800_000_000_000;

async function seed(db: Db): Promise<void> {
  const run = (sql: string, p: (string | number | null)[]) => db.run(sql, p);
  for (const id of ["gone", "lonehead", "heir", "other"]) await run("INSERT INTO persons (id, tier, created_at, eligible_from) VALUES (?, 'T1', ?, ?)", [id, at, at]);
  await run("INSERT INTO hh_household (id, head_person_id, created_at) VALUES ('h1','gone',?)", [T]);
  await run("INSERT INTO hh_member (id, household_id, person_id, relation, status, created_at) VALUES ('m1','h1','heir','spouse','accepted',?)", [T + 1]);
  await run("INSERT INTO hh_member (id, household_id, person_id, relation, status, year_of_birth, created_at) VALUES ('d1','h1',NULL,'son','dependent',2015,?)", [T + 2]);
  await run("INSERT INTO hh_household (id, head_person_id, created_at) VALUES ('h2','lonehead',?)", [T]);
  await run("INSERT INTO hh_member (id, household_id, person_id, relation, status, year_of_birth, created_at) VALUES ('d2','h2',NULL,'ward','dependent',2016,?)", [T + 3]);
  await run("INSERT INTO hh_invite (id, household_id, phone_hash, relation, status, accepted_person_id, created_at, expires_at) VALUES ('i1','h1',NULL,'parent','accepted','gone',?,?)", [T, T + 9]);
  await run("INSERT INTO hh_transfer (id, household_id, from_person, to_person, status, created_at, expires_at) VALUES ('t1','h1','gone','heir','pending',?,?)", [T, T + 9]);
  await run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES ('gone','s1',?)", [at]);
  await run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES ('gone','s2',?)", [at]);
  await run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES ('other','s1',?)", [at]);
  await run("INSERT INTO attestations (id, subject_id, attestor_id, ts) VALUES ('a1','gone','other',?)", [at]);
  await run("INSERT INTO attestations (id, subject_id, attestor_id, ts) VALUES ('a2','other','gone',?)", [at]);
  await run("INSERT INTO enrolments (id, volunteer_id, context_kind, person_id, status, created_at, expires_at) VALUES ('e1','other','shg','gone','activated',?,?)", [at, at]);
  await run("INSERT INTO enrolments (id, volunteer_id, context_kind, person_id, status, created_at, expires_at) VALUES ('e2','gone','shg','other','activated',?,?)", [at, at]);
  await run("INSERT INTO enrolment_rechecks (id, enrolment_id, status, created_at, due_at) VALUES ('r1','e1','open',?,?)", [at, at]);
  await run("INSERT INTO enrolment_rechecks (id, enrolment_id, status, created_at, due_at) VALUES ('r2','e2','open',?,?)", [at, at]);
  await run("INSERT INTO roles (person_id, role, jurisdiction, department, granted_by, granted_at) VALUES ('gone','moderator','','','system',?)", [at]);
  for (const [p, k] of [["gone", "k1"], ["gone", "k2"], ["other", "k3"]]) await run("INSERT INTO issue_links (person_id, link_key, kind, ref_enc, village_lgd, ts) VALUES (?,?,'issue','enc','V1',?)", [p, k, at]);
  for (const p of ["gone", "other"]) await run("INSERT INTO officer_role (person_id, role, department, jurisdiction_lgd, label) VALUES (?, 'officer', 'D', 'V1', 'x')", [p]);
  for (const p of ["gone", "other"]) await run("INSERT INTO cred_idem (person_id, survey_id, nonce_hash, blinded_hash, sig_enc, created_ms) VALUES (?, 's1', 'n', 'b', 'sig', ?)", [p, T]);
  for (const p of ["gone", "other"]) await run("INSERT INTO pin_failures (person_id, source_key, failed, updated_at) VALUES (?, 'src', 2, ?)", [p, at]);
}

/** What must be left after "gone" and "lonehead" are erased, written out row by row. h1 passes to the heir, h2 is dissolved. */
async function seedRemaining(db: Db): Promise<void> {
  const run = (sql: string, p: (string | number | null)[]) => db.run(sql, p);
  for (const id of ["gone", "lonehead", "heir", "other"]) await run("INSERT INTO persons (id, tier, created_at, eligible_from) VALUES (?, 'T1', ?, ?)", [id, at, at]);
  await run("INSERT INTO hh_household (id, head_person_id, created_at) VALUES ('h1','heir',?)", [T]);
  await run("INSERT INTO hh_member (id, household_id, person_id, relation, status, year_of_birth, created_at) VALUES ('d1','h1',NULL,'son','dependent',2015,?)", [T + 2]);
  await run("INSERT INTO hh_invite (id, household_id, phone_hash, relation, status, accepted_person_id, created_at, expires_at) VALUES ('i1','h1',NULL,'parent','accepted',NULL,?,?)", [T, T + 9]);
  await run("INSERT INTO hh_transfer (id, household_id, from_person, to_person, status, created_at, expires_at) VALUES ('t1','h1','gone','heir','cancelled',?,?)", [T, T + 9]);
  for (const [p, s] of [["redacted:0000000000000000", "s1"], ["redacted:1111111111111111", "s2"], ["other", "s1"]]) await run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES (?,?,?)", [p, s, at]);
  await run("INSERT INTO attestations (id, subject_id, attestor_id, ts) VALUES ('a2','other','redacted',?)", [at]);
  await run("INSERT INTO enrolments (id, volunteer_id, context_kind, person_id, status, created_at, expires_at) VALUES ('e1','other','shg','gone','activated',?,?)", [at, at]);
  await run("INSERT INTO enrolments (id, volunteer_id, context_kind, person_id, status, created_at, expires_at) VALUES ('e2','gone','shg','other','activated',?,?)", [at, at]);
  await run("INSERT INTO enrolment_rechecks (id, enrolment_id, status, created_at, due_at) VALUES ('r2','e2','open',?,?)", [at, at]);
  await run("INSERT INTO issue_links (person_id, link_key, kind, ref_enc, village_lgd, ts) VALUES ('other','k3','issue','enc','V1',?)", [at]);
  await run("INSERT INTO officer_role (person_id, role, department, jurisdiction_lgd, label) VALUES ('other', 'officer', 'D', 'V1', 'x')", []);
  await run("INSERT INTO cred_idem (person_id, survey_id, nonce_hash, blinded_hash, sig_enc, created_ms) VALUES ('other', 's1', 'n', 'b', 'sig', ?)", [T]);
  await run("INSERT INTO pin_failures (person_id, source_key, failed, updated_at) VALUES ('other', 'src', 2, ?)", [at]);
}

/** Every row of the touched tables as sorted text, with the random "redacted:" references made equal. */
async function dump(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of TABLES) {
    const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${t}`);
    out[t] = rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k] === null ? null : String(r[k]).replace(/^redacted:[0-9a-f]{16}$/, "redacted:x")]))).sort();
  }
  return out;
}

async function remaining(): Promise<Record<string, string[]>> {
  resetDbForTests(); migrateCivic();
  const db = new SqliteDb(getDb(), false);
  await seedRemaining(db);
  return dump(db);
}
async function onDataLayer(db: Db): Promise<Record<string, string[]>> {
  await seed(db);
  for (const id of ["gone", "lonehead"]) await db.tx((t) => runIdentityErasureHooksAsync(id, t));
  return dump(db);
}

beforeEach(() => { resetDbForTests(); migrateCivic(); });

describe("identity-side erasure hooks on the data layer (S-250) @E2E-306", () => {
  it("every identity-side hook of these modules is registered", () => {
    const hooks = identityErasureHookNames();
    expect(hooks).toEqual(expect.arrayContaining(["core.roles", "households", "identity.enrolment_rechecks", "identity.has_responded", "identity.pin_failures", "identity.attestations", "issues.links", "issues.officer", "identity.cred_idem"]));
  });

  it("the hooks leave exactly the expected rows on SQLite", async () => {
    const expected = await remaining();
    expect(expected.hh_household).toHaveLength(1); // h1 passed to the heir, h2 dissolved
    expect(expected.hh_member).toHaveLength(1);
    expect(expected.has_responded).toHaveLength(3);
    expect(expected.attestations).toHaveLength(1);
    expect(expected.enrolment_rechecks).toHaveLength(1);
    expect(expected.issue_links).toHaveLength(1); // only the other person's link stays
    expect(expected.officer_role).toHaveLength(1);
    expect(expected.cred_idem).toHaveLength(1);
    resetDbForTests(); migrateCivic();
    expect(await onDataLayer(new SqliteDb(getDb(), false))).toEqual(expected);
  });

  const URL_ = process.env.MYSQL_TEST_URL;
  it.skipIf(!URL_)("and the same on MySQL 8.4", { timeout: 120_000 }, async () => {
    const expected = await remaining();
    const c = parseMysqlUrl(URL_!);
    const server = { host: c.host, port: c.port, user: c.user, password: c.password };
    const name = "pp_w2_hk_" + crypto.randomBytes(5).toString("hex");
    const admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 1 });
    await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    const db = new MysqlDb({ ...server, database: name, poolSize: 3 });
    try {
      await migrate(db, identityMysqlMigrations(), { lockName: name });
      expect(await onDataLayer(db)).toEqual(expected);
    } finally { await db.close(); await admin.run(`DROP DATABASE ${name}`); await admin.close(); }
  });
});
