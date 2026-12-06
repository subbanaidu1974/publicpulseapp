import fs from "node:fs";
import path from "node:path";
process.env.CIVIC_DB = ":memory:";
const { surveyMysqlDdl } = await import("./survey-schema-lib");

// Regenerates server/data/schema/survey.mysql.sql from the migrations the code registers (S-252). `--check` only verifies it is current.
const file = path.resolve(import.meta.dirname, "../server/data/schema/survey.mysql.sql");
const ddl = surveyMysqlDdl();
const norm = (s: string) => s.replace(/\r\n/g, "\n");
if (process.argv.includes("--check")) {
  if (!fs.existsSync(file) || norm(fs.readFileSync(file, "utf8")) !== ddl) { console.error("survey.mysql.sql is stale: run npm run backend:schema"); process.exit(1); }
  console.log("survey MySQL schema current");
} else { fs.writeFileSync(file, ddl); console.log("wrote " + (ddl.match(/CREATE TABLE/g) ?? []).length + " tables"); }
