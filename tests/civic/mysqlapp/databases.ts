/**
 * The throw-away databases of the MySQL application run (vitest.mysql-app.config.ts, S-271): one set of identity, issues, survey and audit per
 * vitest worker, made and migrated once for the whole run and emptied between tests by setup.ts.
 */
import { MysqlDb, migrate, parseMysqlUrl } from "../../../server/data";
import { auditMigrations } from "../../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../../server/data/schema/identity";
import { issuesMysqlMigrations } from "../../../server/data/schema/issues";
import { surveyMysqlMigrations } from "../../../server/data/schema/survey";

export const STORES = ["identity", "issues", "survey", "audit"] as const;
export type Store = (typeof STORES)[number];
export const MIGRATIONS = { identity: identityMysqlMigrations, issues: issuesMysqlMigrations, survey: () => surveyMysqlMigrations(), audit: auditMigrations };
export const COLLATION: Record<Store, string> = { identity: "utf8mb4_0900_ai_ci", issues: "utf8mb4_0900_ai_ci", survey: "utf8mb4_0900_ai_ci", audit: "utf8mb4_bin" };

export const databaseName = (run: string, worker: number, store: Store): string => `${run}_${worker}_${store}`;

export function serverConfig(url: string) {
  const c = parseMysqlUrl(url);
  return { host: c.host, port: c.port, user: c.user, password: c.password };
}

export async function createDatabases(url: string, run: string, workers: number): Promise<string[]> {
  const admin = new MysqlDb({ ...serverConfig(url), database: "information_schema", poolSize: 4 });
  const names: string[] = [];
  try {
    await Promise.all(Array.from({ length: workers }, async (_, w) => {
      for (const store of STORES) {
        const name = databaseName(run, w + 1, store);
        await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE ${COLLATION[store]}`);
        names.push(name);
        const db = new MysqlDb({ ...serverConfig(url), database: name, poolSize: 2 });
        try { await migrate(db, MIGRATIONS[store](), { lockName: name }); } finally { await db.close(); }
      }
    }));
  } finally { await admin.close(); }
  return names;
}

export async function dropDatabases(url: string, names: string[]): Promise<void> {
  const admin = new MysqlDb({ ...serverConfig(url), database: "information_schema", poolSize: 1 });
  try { for (const name of names) await admin.run(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.close(); }
}
