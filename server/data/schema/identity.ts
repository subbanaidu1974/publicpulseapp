import fs from "node:fs";
import path from "node:path";
import type { Migration } from "../migrate";
import { upgradeMigrations } from "./upgrades";

/**
 * MySQL schema of the identity store (S-250): the baseline file, then the numbered upgrades of upgrades.ts (S-256). The baseline was translated
 * from the SQLite store (scripts/identity-mysql-schema.ts) and is FROZEN: databases have applied it. A later change is an entry in upgrades.ts.
 */
export const identityMysqlSqlPath = path.join(import.meta.dirname ?? __dirname, "identity.mysql.sql");
export const identityMysqlMigrations = (): Migration[] => [{ id: "identity_mysql_001_baseline", sql: { mysql: fs.readFileSync(identityMysqlSqlPath, "utf8").replace(/\r\n/g, "\n") } }, ...upgradeMigrations("identity")];
