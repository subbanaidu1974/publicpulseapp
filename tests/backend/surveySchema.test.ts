import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { surveyMysqlDdl, surveySqliteObjects } from "../../scripts/survey-schema-lib";
import { type Db } from "../../server/data";
import { splitForeignKeys, SURVEY_MYSQL_TRIGGERS, translateSurveyStore } from "../../server/data/schema/survey";
import { STORE_TABLES } from "../../server/civic/core/stores";
import { mysqlSurvey, MYSQL_URL, sqliteSurvey } from "./surveyDbHelper";

/** S-252: the MySQL schema of the survey store is derived from the SQLite migrations, with the same tables, columns, keys, indexes and refusals. */
describe("survey store MySQL schema is derived from the SQLite store @E2E-340", () => {
  it("server/data/schema/survey.mysql.sql matches what the migrations produce (npm run backend:schema)", () => {
    expect(fs.readFileSync(path.resolve(__dirname, "../../server/data/schema/survey.mysql.sql"), "utf8").replace(/\r\n/g, "\n")).toBe(surveyMysqlDdl());
  });
  it("covers every survey table, every table the store registry says it owns, and every trigger", () => {
    const objects = surveySqliteObjects();
    const tables = objects.filter((o) => o.type === "table" && o.name !== "migrations" && !o.name.startsWith("sqlite_")).map((o) => o.name).sort();
    const ddl = surveyMysqlDdl();
    expect([...ddl.matchAll(/CREATE TABLE IF NOT EXISTS `(\w+)`/g)].map((m) => m[1]).sort()).toEqual(tables);
    expect(STORE_TABLES.survey.filter((t) => t !== "migrations" && t !== "survey_meta" && !tables.includes(t))).toEqual([]);
    expect([...ddl.matchAll(/CREATE TRIGGER `(\w+)`/g)].map((m) => m[1]).sort()).toEqual(objects.filter((o) => o.type === "trigger").map((o) => o.name).sort());
  });
  it("refuses to translate when a trigger has no MySQL twin, or a twin has no original", () => {
    const objects = surveySqliteObjects();
    expect(() => translateSurveyStore([...objects, { type: "trigger", name: "new_rule", tbl_name: "surveys", sql: "CREATE TRIGGER new_rule ..." }])).toThrow(/no MySQL twin for trigger\(s\) new_rule/);
    const first = Object.keys(SURVEY_MYSQL_TRIGGERS)[0];
    expect(() => translateSurveyStore(objects.filter((o) => o.name !== first))).toThrow(/without a SQLite original/);
  });
  it("indexes the response tables by survey, with only the survey id and the random response id in the key (S-274)", () => {
    const ddl = surveyMysqlDdl();
    expect(ddl).toContain("CREATE INDEX `idx_survey_response_survey` ON `survey_response` (`survey_id`);");
    expect(ddl).toContain("CREATE INDEX `idx_survey_response_assisted_survey` ON `survey_response_assisted` (`survey_id`);");
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS `survey_response` \(\s+`id` VARCHAR\(190\)[^\n]*\n\s+`survey_id` VARCHAR\(190\)/);
  });
  it("lifts every REFERENCES clause into a named foreign key", () => {
    expect(splitForeignKeys("t", "CREATE TABLE t (a TEXT NOT NULL REFERENCES p(id), b TEXT)").keys).toEqual([{ table: "t", column: "a", refTable: "p", refColumn: "id" }]);
    expect(() => splitForeignKeys("t", "CREATE TABLE t (a TEXT, FOREIGN KEY (a) REFERENCES p(id))")).toThrow(/not understood/);
    const refs = surveySqliteObjects().filter((o) => o.type === "table").reduce((n, o) => n + (o.sql.match(/\bREFERENCES\b/g)?.length ?? 0), 0);
    expect(surveyMysqlDdl().match(/ADD CONSTRAINT/g)?.length).toBe(refs);
  });
});

const T = "2026-12-01T00:00:00.000Z";
const surveyRow = (id: string, status = "draft") => ({ id, creator_pseudonym: "c", creator_org_kind: "media", topic_class: "bill", title_en: "Title", status, scope_state: "AP", opens_at: T, closes_at: T, wording_hash: "h", created_at: T });
const consultRow = (id: string) => ({ id, creator_pseudonym: "c", department: "d", title_en: "Bill", bill_ref: "b", source_url: "u", scope_state: "AP", opens_at: T, closes_at: T, content_hash: "h", draft_json: "{}", created_at: T });

function refusals(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`survey store refusals on ${label} @E2E-340`, { timeout: 90_000 }, () => {
    it("keeps registered wording frozen (even a trailing space), statuses forward only, public records append-only and the closing report mandatory", async () => {
      const { db, done } = await make();
      try {
        await db.upsert("surveys", surveyRow("s1"), ["id"]);
        await db.run("INSERT INTO survey_questions (id, survey_id, ord, kind, text_en) VALUES ('q1','s1',0,'single','Q')");
        await db.run("INSERT INTO survey_options (id, question_id, ord, label_en) VALUES ('o1','q1',0,'Yes')");
        await expect(db.run("INSERT INTO survey_questions (id, survey_id, ord, kind, text_en) VALUES ('qx','nope',0,'single','Q')")).rejects.toBeDefined();
        await db.run("UPDATE surveys SET status = 'approved' WHERE id = 's1'");
        for (const sql of ["UPDATE surveys SET title_en = 'Other' WHERE id = 's1'", "UPDATE surveys SET title_en = 'Title ' WHERE id = 's1'", "UPDATE surveys SET title_te = 'x' WHERE id = 's1'",
          "UPDATE survey_questions SET text_en = 'Z' WHERE id = 'q1'", "DELETE FROM survey_options WHERE id = 'o1'", "INSERT INTO survey_options (id, question_id, ord, label_en) VALUES ('o2','q1',1,'No')"])
          await expect(db.run(sql), sql).rejects.toThrow(/wording_frozen/);
        await expect(db.run("UPDATE surveys SET status = 'draft' WHERE id = 's1'")).rejects.toThrow(/status_cannot_go_back/);
        await expect(db.run("DELETE FROM surveys WHERE id = 's1'")).rejects.toThrow(/registry_append_only|FOREIGN KEY/i);
        await db.run("UPDATE surveys SET status = 'open', opened_at = ? WHERE id = 's1'", [T]);
        await db.run("INSERT INTO survey_registry_log (survey_id, kind, at) VALUES ('s1','opened',?)", [T]);
        await expect(db.run("UPDATE survey_registry_log SET kind = 'x'")).rejects.toThrow(/registry_append_only/);
        await expect(db.run("DELETE FROM survey_registry_log")).rejects.toThrow(/registry_append_only/);

        await db.upsert("consultations", consultRow("k1"), ["id"]);
        await db.run("UPDATE consultations SET status = 'closed' WHERE id = 'k1'");
        await expect(db.run("UPDATE consultations SET bill_ref = 'other' WHERE id = 'k1'")).rejects.toThrow(/content_frozen/);
        await expect(db.run("UPDATE consultations SET status = 'open' WHERE id = 'k1'")).rejects.toThrow(/status_cannot_go_back/);
        await expect(db.run("UPDATE consultations SET status = 'completed' WHERE id = 'k1'")).rejects.toThrow(/closing_report_required/);
        await db.run("INSERT INTO consultation_reports (consultation_id, snapshot_json, snapshot_hash, publisher_pseudonym, published_at) VALUES ('k1','{}','h','p',?)", [T]);
        await db.run("UPDATE consultations SET status = 'completed' WHERE id = 'k1'");
        await expect(db.run("UPDATE consultations SET status = 'closed' WHERE id = 'k1'")).rejects.toThrow(/status_cannot_go_back/);
        await expect(db.run("DELETE FROM consultation_reports")).rejects.toThrow(/registry_append_only/);
      } finally { await done(); }
    });
  });
}
refusals("SQLite", sqliteSurvey);
if (MYSQL_URL) refusals("MySQL 8.4", mysqlSurvey);
