/**
 * The migration job (S-275): brings every MySQL database of the application to the current migrations. Run it once per deploy, BEFORE the
 * servers of the new version start (docker-compose.replicas.yml runs it as a one-shot service). The servers do not migrate MySQL themselves.
 *
 *   tsx scripts/db-migrate.ts                 apply what is pending, under a per-database lock
 *   tsx scripts/db-migrate.ts --status        only report (creates the empty `migrations` table if it is missing); exit 1 when something is pending
 *   tsx scripts/db-migrate.ts --only identity,issues
 *
 * One variable per database, in the schema order: PP_MIGRATE_<NAME>_URL=mysql://user@host:port/database with NAME one of IDENTITY, ISSUES,
 * SURVEY, AUDIT, SHARED, CONTENT, HISTORY, IDEMPOTENCY; PP_MIGRATE_<NAME>_PASSWORD replaces the password in the URL; PP_DB_TLS_CA is the PEM file
 * of the certificate authority of the database server. The user needs DDL rights on that database (the application users deliberately do not
 * have them, scripts/db-grants.ts), so use a separate migration user. A database with no variable is skipped and named as skipped.
 *
 * Exit codes: 0 done (or up to date); 1 a database could not be migrated (a migration failed, the server was not reachable, drift was found) or
 * --status found something pending; 2 usage or configuration error (unknown option, a URL that is not mysql://, nothing configured).
 * Nothing is printed that contains a password. MySQL DDL cannot be rolled back: after a failure read docs/backend/MIGRATIONS.md, fix, run again.
 */
import fs from "node:fs";
import { MysqlDb, parseMysqlUrl, type Db } from "../server/data";
import { JOB_SCHEMAS, formatJob, runMigrationJob, type JobTarget } from "../server/data/migrateJob";
import { readSecret, type SecretEnv } from "../server/data/secrets";
import { assertDbTls } from "../server/data/tlsPolicy";

export async function main(argv: string[], env: SecretEnv = process.env, log: (s: string) => void = console.log): Promise<number> {
  const statusOnly = argv.includes("--status");
  const onlyArg = argv.indexOf("--only");
  const only = onlyArg >= 0 ? (argv[onlyArg + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : null;
  const known = JOB_SCHEMAS.map((s) => s.name);
  for (const flag of argv.filter((a) => a.startsWith("--") && !["--status", "--only"].includes(a))) { log(`unknown option ${flag}`); return 2; }
  if (only && (!only.length || only.some((n) => !known.includes(n)))) { log(`--only takes some of: ${known.join(", ")}`); return 2; }

  const opened: Db[] = [];
  const targets: JobTarget[] = [];
  try {
    assertDbTls(env); // S-272: TLS settings are checked before any connection is opened
    for (const s of JOB_SCHEMAS) {
      if (only && !only.includes(s.name)) continue;
      const key = `PP_MIGRATE_${s.name.toUpperCase()}`;
      const url = readSecret(`${key}_URL`, env);
      if (!url) {
        if (only) { log(`${key}_URL is not set`); return 2; }
        log(`${s.name}: skipped (${key}_URL is not set)`);
        continue;
      }
      let cfg;
      try { if (!/^mysql:\/\//i.test(url)) throw new Error("scheme"); cfg = parseMysqlUrl(url); } catch { log(`${key}_URL is not a mysql:// URL`); return 2; }
      const password = readSecret(`${key}_PASSWORD`, env), caFile = readSecret("PP_DB_TLS_CA", env);
      const db = new MysqlDb({ ...cfg, ...(password ? { password } : {}), ...(caFile ? { ca: fs.readFileSync(caFile, "utf8") } : {}), poolSize: 2 });
      opened.push(db);
      targets.push({ name: s.name, db });
    }
    if (!targets.length) { log("nothing to do: no PP_MIGRATE_<NAME>_URL is set"); return 2; }
    const result = await runMigrationJob(targets, { statusOnly });
    log(formatJob(result, statusOnly));
    if (!result.ok) return 1;
    if (statusOnly && result.reports.some((r) => r.pending.length)) return 1;
    return 0;
  } catch (e) {
    log("migration job could not run: " + (e as Error).message.replace(/\/\/[^@/\s]*@/g, "//***@"));
    return 2;
  } finally { for (const db of opened) await db.close().catch(() => undefined); }
}

if (/db-migrate\.(ts|cjs)$/.test(process.argv[1] ?? "")) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(String((e as Error).message).replace(/\/\/[^@/\s]*@/g, "//***@")); process.exit(2); });
