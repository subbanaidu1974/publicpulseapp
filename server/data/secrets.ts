/**
 * Database secrets and connection settings (S-272). Secrets are read in this one place, so that a secrets manager can later be put behind
 * `readSecret` without touching callers. A secret is the environment variable NAME, or the content of the file named by NAME_FILE (a mounted
 * secret, which then does not show in `docker inspect` or a process environment). No vendor secrets manager is used today. Error messages name
 * the variable and never repeat its value.
 */
import fs from "node:fs";
import { parseMysqlUrl, type MysqlConfig } from "./mysqlAdapter";
import { assertDbTls } from "./tlsPolicy";

export type SecretEnv = Record<string, string | undefined>;

/**
 * The value of a secret, or undefined when neither NAME nor NAME_FILE is set (or both are empty). Line breaks at the end of the file are not part
 * of the secret. Throws when both are set (which one is meant cannot be guessed), or the file cannot be read or is empty.
 */
export function readSecret(name: string, env: SecretEnv = process.env): string | undefined {
  const v = env[name] || undefined;
  const file = env[`${name}_FILE`];
  if (!file) return v;
  if (v) throw new Error(`${name} and ${name}_FILE are both set: set one of them`);
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { throw new Error(`${name}_FILE names a file that cannot be read`); }
  const value = text.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
  if (!value) throw new Error(`${name}_FILE names an empty file`);
  return value;
}

export type StoreSchema = "identity" | "issues" | "survey" | "audit";

/**
 * The MySQL connection of one store from the environment, or null when none is configured:
 *   PP_DB_<STORE>_URL       mysql://user@host:port/database   (a password may be in the URL, but is better kept apart)
 *   PP_DB_<STORE>_PASSWORD  replaces the password of the URL
 *   PP_DB_TLS_CA            path of the PEM file with the certificate authority of the database server
 * A password can be given as a file instead: PP_DB_<STORE>_PASSWORD_FILE.
 * `audit_redact` (PP_DB_AUDIT_REDACT_URL, PP_DB_AUDIT_REDACT_PASSWORD) is the audit schema's erasure user, a different user from `audit`
 * (server/data/grants.ts). Each store has its own user, so there is deliberately no shared fallback. The running application still uses SQLite.
 */
export function mysqlConfigFromEnv(store: StoreSchema | "audit_redact", env: SecretEnv = process.env): MysqlConfig | null {
  const key = `PP_DB_${store.toUpperCase()}`;
  const url = readSecret(`${key}_URL`, env);
  if (!url) return null;
  let cfg: MysqlConfig;
  try { cfg = parseMysqlUrl(url); } catch { throw new Error(`${key}_URL is not a mysql:// URL`); }
  assertDbTls({ NODE_ENV: env.NODE_ENV, CIVIC_ENV: env.CIVIC_ENV, PP_DB_TLS_CA: env.PP_DB_TLS_CA, [`${key}_URL`]: url }); // S-272: refuse non-TLS settings before anything connects
  const password = readSecret(`${key}_PASSWORD`, env);
  const caFile = env.PP_DB_TLS_CA || undefined; // already a path, so it has no _FILE form
  const pool = Number(env[`${key}_POOL`]); // connections this process holds to the store; unset or not a whole number from 1 to 100: the adapter default (10)
  return { ...cfg, ...(password ? { password } : {}), ...(caFile ? { ca: fs.readFileSync(caFile, "utf8") } : {}), ...(Number.isInteger(pool) && pool >= 1 && pool <= 100 ? { poolSize: pool } : {}) };
}
