import fs from "node:fs";
import path from "node:path";
import type { Migration } from "../migrate";
import { upgradeMigrations } from "./upgrades";
import { translateSqlite, type SqliteObject } from "./translate";

/**
 * MySQL schema of the survey store (S-252). Derived from what SQLite reports for the migrated store, like the identity and issues schemas.
 * translate.ts deliberately refuses foreign keys, triggers and WITHOUT ROWID, so this file handles them for this store:
 *  - WITHOUT ROWID is dropped (InnoDB tables are clustered on the primary key already);
 *  - REFERENCES clauses are lifted out and re-added as named foreign keys after all tables exist;
 *  - every SQLite trigger has a hand-written MySQL twin below, and translation fails when the two sets differ.
 * Frozen-wording triggers compare the bytes (CAST AS BINARY) because utf8mb4_bin ignores trailing spaces. One known difference: SQLite also
 * refuses `SET status` on a completed consultation to the same value; MySQL cannot tell which columns an UPDATE named, so it lets that no-op pass.
 * survey.mysql.sql is the baseline and is FROZEN (S-256): later changes are entries in upgrades.ts, a new trigger in both places.
 * `surveyMysqlMigrations(ddl)` with a DDL text builds that database alone, without the upgrades (tests).
 */
export const surveyMysqlSqlPath = path.join(import.meta.dirname ?? __dirname, "survey.mysql.sql");
export const surveyMysqlMigrations = (ddl?: string): Migration[] =>
  [{ id: "survey_mysql_001_baseline", sql: { mysql: ddl ?? fs.readFileSync(surveyMysqlSqlPath, "utf8").replace(/\r\n/g, "\n") } }, ...(ddl === undefined ? upgradeMigrations("survey") : [])];

const refuse = (code: string) => `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${code}'`;
const always = (name: string, event: string, table: string, code: string) => `CREATE TRIGGER \`${name}\` BEFORE ${event} ON \`${table}\` FOR EACH ROW ${refuse(code)};`;
const when = (name: string, event: string, table: string, cond: string, code: string) =>
  `CREATE TRIGGER \`${name}\` BEFORE ${event} ON \`${table}\` FOR EACH ROW BEGIN IF ${cond} THEN ${refuse(code)}; END IF; END;`;
const changed = (cols: string[]) => cols.map((c) => `NOT (CAST(NEW.\`${c}\` AS BINARY) <=> CAST(OLD.\`${c}\` AS BINARY))`).join(" OR ");

const FROZEN_SURVEY = ["title_en", "title_te", "topic_class", "election_choice", "scope_state", "scope_units", "opens_at", "closes_at", "wording_hash", "version", "department", "creator_org_kind", "creator_org_code", "creator_pseudonym"];
const FROZEN_CONSULT = ["draft_json", "title_en", "title_te", "department", "bill_ref", "source_url", "scope_state", "scope_units", "opens_at", "closes_at", "creator_pseudonym"];
const surveyNotDraft = (id: string) => `(SELECT status FROM surveys WHERE id = ${id}) <> 'draft'`;
const optionNotDraft = (q: string) => `(SELECT s.status FROM survey_questions q JOIN surveys s ON s.id = q.survey_id WHERE q.id = ${q}) <> 'draft'`;

const appendOnly: [string, string, string, string][] = [
  ["survey_versions_no_update", "UPDATE", "survey_versions", "registry_append_only"], ["survey_versions_no_delete", "DELETE", "survey_versions", "registry_append_only"],
  ["cancellations_no_update", "UPDATE", "cancellations", "registry_append_only"], ["cancellations_no_delete", "DELETE", "cancellations", "registry_append_only"],
  ["registry_log_no_update", "UPDATE", "survey_registry_log", "registry_append_only"], ["registry_log_no_delete", "DELETE", "survey_registry_log", "registry_append_only"],
  ["panel_reviews_no_update", "UPDATE", "panel_reviews", "registry_append_only"], ["panel_reviews_no_delete", "DELETE", "panel_reviews", "registry_append_only"],
  ["survey_results_no_update", "UPDATE", "survey_results", "published survey figures are immutable"], ["survey_results_no_delete", "DELETE", "survey_results", "published survey figures are immutable"],
  ["consultation_versions_no_update", "UPDATE", "consultation_versions", "registry_append_only"], ["consultation_versions_no_delete", "DELETE", "consultation_versions", "registry_append_only"],
  ["consultation_log_no_update", "UPDATE", "consultation_log", "registry_append_only"], ["consultation_log_no_delete", "DELETE", "consultation_log", "registry_append_only"],
  ["consultation_panel_no_update", "UPDATE", "consultation_panel_reviews", "registry_append_only"], ["consultation_panel_no_delete", "DELETE", "consultation_panel_reviews", "registry_append_only"],
  ["consultation_reports_no_update", "UPDATE", "consultation_reports", "registry_append_only"], ["consultation_reports_no_delete", "DELETE", "consultation_reports", "registry_append_only"],
];
const conditional: [string, string, string, string, string][] = [
  ["surveys_no_delete", "DELETE", "surveys", "OLD.status <> 'draft'", "registry_append_only"],
  ["surveys_wording_frozen", "UPDATE", "surveys", `OLD.status <> 'draft' AND (${changed(FROZEN_SURVEY)})`, "wording_frozen"],
  ["surveys_status_forward", "UPDATE", "surveys", "(OLD.status IN ('closed','cancelled') AND NEW.status <> OLD.status) OR (OLD.status IN ('approved','open') AND NEW.status IN ('draft','in_review'))", "status_cannot_go_back"],
  ["survey_questions_frozen_i", "INSERT", "survey_questions", surveyNotDraft("NEW.survey_id"), "wording_frozen"],
  ["survey_questions_frozen_u", "UPDATE", "survey_questions", surveyNotDraft("OLD.survey_id"), "wording_frozen"],
  ["survey_questions_frozen_d", "DELETE", "survey_questions", surveyNotDraft("OLD.survey_id"), "wording_frozen"],
  ["survey_options_frozen_i", "INSERT", "survey_options", optionNotDraft("NEW.question_id"), "wording_frozen"],
  ["survey_options_frozen_u", "UPDATE", "survey_options", optionNotDraft("OLD.question_id"), "wording_frozen"],
  ["survey_options_frozen_d", "DELETE", "survey_options", optionNotDraft("OLD.question_id"), "wording_frozen"],
  ["consultations_no_delete", "DELETE", "consultations", "OLD.status <> 'draft'", "registry_append_only"],
  ["consultations_content_frozen", "UPDATE", "consultations", `OLD.status <> 'draft' AND (${changed(FROZEN_CONSULT)})`, "content_frozen"],
  ["consultations_status_forward", "UPDATE", "consultations", "(OLD.status IN ('closed','completed') AND NEW.status <> OLD.status AND NOT (OLD.status = 'closed' AND NEW.status = 'completed')) OR (OLD.status IN ('approved','open') AND NEW.status IN ('draft','in_review'))", "status_cannot_go_back"],
  ["consultations_completed_needs_report", "UPDATE", "consultations", "NEW.status = 'completed' AND NOT EXISTS (SELECT 1 FROM consultation_reports r WHERE r.consultation_id = NEW.id AND r.status = 'published')", "closing_report_required"],
];
export const SURVEY_MYSQL_TRIGGERS: Record<string, string> = Object.fromEntries([
  ...appendOnly.map(([n, e, t, c]) => [n, always(n, e, t, c)]),
  ...conditional.map(([n, e, t, w, c]) => [n, when(n, e, t, w, c)]),
]);

export interface ForeignKey { table: string; column: string; refTable: string; refColumn: string }
export function splitForeignKeys(table: string, sql: string): { sql: string; keys: ForeignKey[] } {
  const keys: ForeignKey[] = [];
  if (/\bFOREIGN\s+KEY\b/i.test(sql)) throw new Error(`table ${table}: a table-level REFERENCES clause was not understood`);
  const out = sql.replace(/([(,\n])(\s*)(\w+)(\s+[^,\n]*?)\s+REFERENCES\s+(\w+)\s*\(\s*(\w+)\s*\)/g, (_m, lead: string, ws: string, column: string, rest: string, refTable: string, refColumn: string) => {
    keys.push({ table, column, refTable, refColumn });
    return lead + ws + column + rest;
  });
  if (/\bREFERENCES\b/i.test(out)) throw new Error(`table ${table}: a REFERENCES clause was not understood`);
  return { sql: out, keys };
}

export function translateSurveyStore(objects: SqliteObject[]): string {
  const triggers = objects.filter((o) => o.type === "trigger").map((o) => o.name).sort();
  const unknown = triggers.filter((n) => !SURVEY_MYSQL_TRIGGERS[n]);
  if (unknown.length) throw new Error("survey store: no MySQL twin for trigger(s) " + unknown.join(", "));
  const gone = Object.keys(SURVEY_MYSQL_TRIGGERS).filter((n) => !triggers.includes(n));
  if (gone.length) throw new Error("survey store: MySQL trigger(s) without a SQLite original: " + gone.join(", "));
  const keys: ForeignKey[] = [];
  const plain: SqliteObject[] = objects.filter((o) => o.type !== "trigger").map((o) => {
    if (o.type !== "table") return o;
    const f = splitForeignKeys(o.name, o.sql.replace(/\)\s*WITHOUT ROWID\s*$/i, ")"));
    keys.push(...f.keys);
    return { ...o, sql: f.sql };
  });
  keys.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  const fkName = (k: ForeignKey) => `fk_${k.table}_${k.column}`;
  for (const k of keys) plain.push({ type: "index", name: fkName(k), tbl_name: k.table, sql: `CREATE INDEX ${fkName(k)} ON ${k.table} (${k.column})` });
  const parts = [translateSqlite(plain).trimEnd()];
  for (const k of keys) parts.push(`ALTER TABLE \`${k.table}\` ADD CONSTRAINT \`${fkName(k)}\` FOREIGN KEY (\`${k.column}\`) REFERENCES \`${k.refTable}\` (\`${k.refColumn}\`);`);
  for (const n of triggers) parts.push(SURVEY_MYSQL_TRIGGERS[n]);
  return parts.join("\n\n") + "\n";
}
