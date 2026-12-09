import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grantRoleAsync, migrate as migrateCivic, resetDbForTests, revokeRoleAsync, useAuditWriter } from "../../server/civic/core";
import { createPoll } from "../../server/civic/broadcast";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { migrate, MysqlDb, parseMysqlUrl, type Db } from "../../server/data";
import { auditMigrations } from "../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { MYSQL_URL, mysqlSurvey, type Handle } from "./surveyDbHelper";

/**
 * T-26 on MySQL: the audit append is awaited inside the action's transaction. With the log on its own database and pool, many actions at once
 * finish (no deadlock, no pool starvation), and a log that cannot be written rolls the action back.
 */
async function scratch(kind: string, migrations: Parameters<typeof migrate>[1], poolSize: number): Promise<Handle> {
  const name = `pp_w2_${kind}_` + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(MYSQL_URL!);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const db = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!, name), poolSize });
  const done = async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); };
  try { await migrate(db, migrations); } catch (e) { await done(); throw e; }
  return { db, done };
}

describe.skipIf(!MYSQL_URL)("audit write inside the action transaction on mysql @E2E-417", { timeout: 120_000 }, () => {
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const poll = { title_en: "Water supply poll", questions: [{ kind: "single", text_en: "How reliable is your water?", options: [{ label_en: "Reliable" }, { label_en: "Not reliable" }] }] };
  let identity: Handle, audit: Handle, survey: Handle;
  beforeAll(async () => {
    resetDbForTests(); migrateCivic();
    identity = await scratch("ri", identityMysqlMigrations(), 4);
    audit = await scratch("ra", auditMigrations(), 2);
    survey = await mysqlSurvey();
    setSurveyDb(survey.db);
    useAuditWriter(audit.db);
  });
  afterAll(async () => { useAuditWriter(null); setSurveyDb(null); for (const h of [identity, audit, survey]) await h?.done(); });

  const people = Array.from({ length: 12 }, () => crypto.randomUUID());
  const count = async (db: Db, sql: string): Promise<number> => Number((await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${sql}`))!.c);

  it("twelve grants at once on a pool of four, with a log pool of two, all commit with their rows", async () => {
    for (const id of people) await identity.db.run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", [id, NOW.toISOString(), NOW.toISOString()]);
    await Promise.all(people.map((id) => grantRoleAsync("system", id, "moderator", null, null, identity.db)));
    expect([await count(identity.db, "roles"), await count(audit.db, "audit_log WHERE action = 'role.grant'")]).toEqual([12, 12]);
  });

  it("with the log unwritable, a revoke, a grant and a poll open all roll back", async () => {
    await createPoll("admin-1", poll, NOW);
    await audit.db.exec("RENAME TABLE audit_log TO audit_log_off");
    try {
      await expect(revokeRoleAsync("system", people[0], "moderator", identity.db)).rejects.toThrow(/audit_log/);
      await expect(grantRoleAsync("system", people[1], "geo_reviewer", null, null, identity.db)).rejects.toThrow(/audit_log/);
      await expect(createPoll("admin-1", poll, NOW)).rejects.toThrow(/audit_log/);
    } finally { await audit.db.exec("RENAME TABLE audit_log_off TO audit_log"); }
    expect(await count(identity.db, "roles")).toBe(12);
    expect(await count(survey.db, "bpoll_polls")).toBe(1);
  });
});
