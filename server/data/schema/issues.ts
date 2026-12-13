import fs from "node:fs";
import path from "node:path";
import type { Migration } from "../migrate";
import { upgradeMigrations } from "./upgrades";

/**
 * MySQL schema of the issues store (S-251): the baseline file, then the numbered upgrades of upgrades.ts (S-256). The baseline was translated
 * from the SQLite store (scripts/issues-mysql-schema.ts) and is FROZEN: databases have applied it. A later change is an entry in upgrades.ts.
 */
export const issuesMysqlSqlPath = path.join(import.meta.dirname ?? __dirname, "issues.mysql.sql");
export const issuesMysqlMigrations = (): Migration[] => [{ id: "issues_mysql_001_baseline", sql: { mysql: fs.readFileSync(issuesMysqlSqlPath, "utf8").replace(/\r\n/g, "\n") } }, ...upgradeMigrations("issues")];
