import fs from "node:fs";
import path from "node:path";
import type { Migration } from "../migrate";

/**
 * MySQL schema of the issues store (S-251). The DDL file is GENERATED from the SQLite migrations by scripts/issues-mysql-schema.ts
 * (npm run backend:schema) and tests/backend/issuesSchema.test.ts fails when it is stale. One baseline for the not-yet-live database: once a
 * production MySQL exists (S-256), changes become new migrations after this one and the baseline is never regenerated again.
 */
export const issuesMysqlSqlPath = path.join(import.meta.dirname ?? __dirname, "issues.mysql.sql");
export const issuesMysqlMigrations = (): Migration[] => [{ id: "issues_mysql_001_baseline", sql: { mysql: fs.readFileSync(issuesMysqlSqlPath, "utf8").replace(/\r\n/g, "\n") } }];
