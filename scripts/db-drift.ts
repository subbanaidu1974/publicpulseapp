/**
 * Schema drift check (S-249): compares a live MySQL database with what the migrations of one schema create. Exit 0 no drift, 1 drift, 2 could not check.
 *   DB_DRIFT_URL=mysql://user:pass@host:port/database npx tsx scripts/db-drift.ts <identity|issues|audit>
 * DB_DRIFT_REFERENCE_URL names the server where the throw-away reference database is made (it needs CREATE and DROP DATABASE). Use a server
 * of the same MySQL version; when unset, the live server is used, which is only acceptable for a local or staging database.
 */
import { MysqlDb, checkDrift, formatDrift, parseMysqlUrl, type Migration } from "../server/data";
import { auditMigrations } from "../server/data/schema/audit";
import { identityMysqlMigrations } from "../server/data/schema/identity";
import { issuesMysqlMigrations } from "../server/data/schema/issues";

export const SCHEMAS: Record<string, () => Migration[]> = { identity: identityMysqlMigrations, issues: issuesMysqlMigrations, audit: auditMigrations };

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log): Promise<number> {
  const list = SCHEMAS[argv[0] ?? ""];
  if (!list || !env.DB_DRIFT_URL) { log(`usage: DB_DRIFT_URL=mysql://... tsx scripts/db-drift.ts <${Object.keys(SCHEMAS).join("|")}>`); return 2; }
  const cfg = parseMysqlUrl(env.DB_DRIFT_URL);
  const ref = parseMysqlUrl(env.DB_DRIFT_REFERENCE_URL || env.DB_DRIFT_URL);
  const live = new MysqlDb({ ...cfg, poolSize: 2 });
  try {
    const report = await checkDrift(live, { host: ref.host, port: ref.port, user: ref.user, password: ref.password }, list(), { prefix: env.DB_DRIFT_PREFIX || undefined });
    log(formatDrift(report));
    return report.ok ? 0 : 1;
  } catch (e) {
    log("drift check failed: " + (e as Error).message);
    return 2;
  } finally { await live.close(); }
}

if (/db-drift\.ts$/.test(process.argv[1] ?? "")) process.exit(await main(process.argv.slice(2)));
