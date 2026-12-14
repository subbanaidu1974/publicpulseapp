/**
 * Startup validation of the TLS settings of every MySQL connection (S-272). Pure functions over an environment object so that they can be
 * tested without a database and called before any connection is opened. Messages name the variable, never a value.
 *
 * Rules:
 *  - in production (NODE_ENV or CIVIC_ENV = production) every database connection uses TLS, also one to this machine; TLS cannot be switched off;
 *  - another machine is named by a host name, not an IP address (the certificate is checked against the name);
 *  - the CA file named by PP_DB_TLS_CA must be readable, and in production contain a PEM certificate;
 *  - PP_DB_TLS_INSECURE and similar switches do not exist: there is no way to skip certificate checks.
 */
import fs from "node:fs";
import { isIP } from "node:net";
import { isLoopbackHost, parseMysqlUrl } from "./mysqlAdapter";
import { readSecret } from "./secrets";

export type TlsEnv = Record<string, string | undefined>;

export const isProductionDb = (env: TlsEnv = process.env): boolean => env.NODE_ENV === "production" || env.CIVIC_ENV === "production";

const URL_NAME = /^(PP_(?:DB|MIGRATE)_[A-Z_]+_URL)(_FILE)?$/;

/** Every problem found; an empty list means the settings are acceptable. */
export function dbTlsProblems(env: TlsEnv = process.env): string[] {
  const problems: string[] = [];
  const prod = isProductionDb(env);
  const caFile = env.PP_DB_TLS_CA;
  if (caFile) {
    try {
      if (!prod) fs.accessSync(caFile);
      else if (!/-----BEGIN CERTIFICATE-----/.test(fs.readFileSync(caFile, "utf8"))) problems.push("PP_DB_TLS_CA does not contain a PEM certificate");
    } catch { problems.push("PP_DB_TLS_CA names a file that cannot be read"); }
  }
  for (const [key, set] of Object.entries(env)) {
    const m = URL_NAME.exec(key);
    if (!m || !set) continue;
    const name = m[1];
    let value = set;
    if (m[2]) {
      try { value = readSecret(name, env)!; } catch (e) { problems.push((e as Error).message); continue; }
    }
    let cfg;
    try { cfg = parseMysqlUrl(value); } catch { problems.push(`${name} is not a mysql:// URL`); continue; }
    const q = new URL(value).searchParams;
    if (["ssl", "tls", "sslmode"].some((k) => /^(false|0|disabled?|off)$/i.test(q.get(k) ?? ""))) problems.push(`${name} switches TLS off`);
    if (!isLoopbackHost(cfg.host) && isIP(cfg.host)) problems.push(`${name} names its host by an IP address; use the host name in the server certificate`);
    if (prod && isLoopbackHost(cfg.host) && !caFile) problems.push(`${name}: in production a database on this machine also needs TLS; set PP_DB_TLS_CA to the authority that signed its certificate`);
  }
  return problems;
}

/** Throws one error listing every problem; call before connecting. */
export function assertDbTls(env: TlsEnv = process.env): void {
  const p = dbTlsProblems(env);
  if (p.length) throw new Error(`database TLS settings refused: ${p.join("; ")}`);
}
