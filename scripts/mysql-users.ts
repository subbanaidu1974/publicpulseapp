/**
 * Creates the application's MySQL users and grants them (S-272), for the MySQL container of deploy/docker-compose.mysql.staging.yml.
 * Run it AFTER the migration job: the audit grants are on tables, which must exist. Safe to run again (it also resets the passwords).
 * The grants are the ones of server/data/grants.ts; this script only executes them.
 *
 * Reads PP_SETUP_URL (an administrator, mysql://root@host:port/mysql), PP_SETUP_PASSWORD, PP_DB_TLS_CA and one password per user:
 * PP_DB_IDENTITY_PASSWORD, PP_DB_ISSUES_PASSWORD, PP_DB_SURVEY_PASSWORD, PP_DB_AUDIT_PASSWORD, PP_DB_AUDIT_VERIFY_PASSWORD,
 * PP_DB_AUDIT_REDACT_PASSWORD (each also as <NAME>_FILE). PP_SETUP_STORES (default identity,issues,survey,audit) names the stores this server
 * holds: with audit or identity on an instance of its own, run it once per instance. Passwords are never printed.
 */
import fs from "node:fs";
import { MysqlDb, mysqlAccount, parseMysqlUrl, storeAccounts, storeGrants } from "../server/data";
import { readSecret, type SecretEnv, type StoreSchema } from "../server/data/secrets";
import { assertDbTls } from "../server/data/tlsPolicy";

export async function main(env: SecretEnv = process.env, log: (s: string) => void = console.log): Promise<number> {
  const need = (name: string): string => {
    const v = readSecret(name, env);
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const accounts = storeAccounts("pp_");
  const byStore: Record<StoreSchema, [string, string][]> = {
    identity: [[accounts.identity.user, "PP_DB_IDENTITY_PASSWORD"]], issues: [[accounts.issues.user, "PP_DB_ISSUES_PASSWORD"]], survey: [[accounts.survey.user, "PP_DB_SURVEY_PASSWORD"]],
    audit: [[accounts.audit.app, "PP_DB_AUDIT_PASSWORD"], [accounts.audit.verifier, "PP_DB_AUDIT_VERIFY_PASSWORD"], [accounts.audit.redactor, "PP_DB_AUDIT_REDACT_PASSWORD"]],
  };
  const stores = (readSecret("PP_SETUP_STORES", env) ?? Object.keys(byStore).join(",")).split(",").map((s) => s.trim()).filter(Boolean) as StoreSchema[];
  if (!stores.length || stores.some((s) => !Object.hasOwn(byStore, s))) throw new Error(`PP_SETUP_STORES takes some of: ${Object.keys(byStore).join(", ")}`);
  const wanted = stores.flatMap((s) => byStore[s]);
  // everything is checked before anything is connected to or changed
  const passwords = wanted.map(([user, name]) => {
    const password = need(name);
    if (!/^[A-Za-z0-9]{24,128}$/.test(password)) throw new Error(`${name} must be 24 to 128 letters and digits (openssl rand -hex 24)`);
    return [user, password] as const;
  });
  const url = need("PP_SETUP_URL");
  assertDbTls({ NODE_ENV: env.NODE_ENV, PP_DB_TLS_CA: env.PP_DB_TLS_CA, PP_SETUP_URL: url });
  const ca = readSecret("PP_DB_TLS_CA", env);
  const db = new MysqlDb({ ...parseMysqlUrl(url), password: need("PP_SETUP_PASSWORD"), ...(ca ? { ca: fs.readFileSync(ca, "utf8") } : {}), poolSize: 1 });
  try {
    for (const [user, password] of passwords) {
      const account = mysqlAccount(user, "%");
      await db.exec(`CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY '${password}' REQUIRE SSL`);
      await db.exec(`ALTER USER ${account} IDENTIFIED BY '${password}' REQUIRE SSL`);
    }
    for (const statement of storeGrants(accounts, "%", stores)) await db.exec(statement);
    log(`users and grants are in place: ${passwords.map(([u]) => u).join(", ")}`);
    return 0;
  } finally { await db.close().catch(() => undefined); }
}

// an error from the server can quote the statement, which holds a password: print only what cannot
if (/mysql-users\.(ts|cjs)$/.test(process.argv[1] ?? "")) main().then((code) => process.exit(code), (e) => { console.error(String((e as Error).message).replace(/IDENTIFIED BY '[^']*'?/gi, "IDENTIFIED BY '***'")); process.exit(1); });
