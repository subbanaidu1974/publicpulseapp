/**
 * The shared Playwright web server with the identity, issues, survey and audit stores on MySQL (S-271). playwright.config.ts starts this instead of
 * `npm run dev` when E2E_MYSQL_URL is set:   E2E_MYSQL_URL=mysql://root:pp_root@127.0.0.1:3307 npx playwright test
 *
 * It makes four throw-away databases (e2e_<port>_<store>, emptied at every start), copies the fresh SQLite stores into them the way the
 * cutover tool does, then starts server.ts with the store switches. The audit database gets the separate application and redaction users of
 * server/data/grants.ts, so the audit switch runs under the real grants. The PP_* settings exist only inside this process: specs that start their
 * own server inherit the environment of the Playwright run, and must stay on SQLite.
 *
 * For a test server only: it DROPS the databases and users it names. E2E_MYSQL_URL must be an account that may create users.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import "../server/civic"; // registers every SQLite migration, as server.ts does
import { getKeys, migrate } from "../server/civic/core";
import { closeStores, storeFile } from "../server/civic/core/stores";
import { SWITCHABLE } from "../server/civic/core/storeSwitch";
import { MysqlDb, SqliteDb, auditGrants, migrate as migrateDb, parseMysqlUrl, type AuditUsers } from "../server/data";
import { addLazyColumns, copyStore } from "../server/data/cutover";
import { AuditStore } from "../server/data/repos/audit";
import { auditMigrations } from "../server/data/schema/audit";
import { identityMysqlMigrations } from "../server/data/schema/identity";
import { issuesMysqlMigrations } from "../server/data/schema/issues";
import { surveyMysqlMigrations } from "../server/data/schema/survey";

const MIGRATIONS = { identity: identityMysqlMigrations, issues: issuesMysqlMigrations, survey: () => surveyMysqlMigrations() };

/** The audit database: migrated by the administrator, the fresh log copied over, and the three users with their grants. */
async function auditStore(url: string, root: mysql.Connection): Promise<Record<string, string>> {
  const prefix = `e2e_${Number(process.env.PORT) || 3000}_`;
  const name = prefix + "audit";
  await root.query(`DROP DATABASE IF EXISTS ${name}`);
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const target = new MysqlDb({ ...parseMysqlUrl(url, name), poolSize: 4 });
  try {
    await migrateDb(target, auditMigrations());
    const source = SqliteDb.open(storeFile("audit"), { readOnly: true });
    try {
      const report = await copyStore({ store: "audit", source, target });
      if (!report.verify.ok) throw new Error(`the copy of the audit store differs: ${report.verify.differing.join(", ")}`);
      await new AuditStore(target, getKeys()).adoptHead();
    } finally { await source.close(); }
  } finally { await target.close(); }

  const users: AuditUsers = { app: prefix + "a_app", verifier: prefix + "a_verify", redactor: prefix + "a_redact" };
  const password = crypto.randomBytes(18).toString("base64url");
  for (const user of Object.values(users)) {
    await root.query(`DROP USER IF EXISTS '${user}'@'%'`);
    await root.query(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
  }
  for (const grant of auditGrants(name, users)) await root.query(grant);
  const as = (user: string): string => {
    const at = new URL(url);
    at.username = user;
    at.password = password;
    at.pathname = "/" + name;
    return at.toString();
  };
  return { PP_AUDIT_STORE: "data", PP_DB_AUDIT_URL: as(users.app), PP_DB_AUDIT_REDACT_URL: as(users.redactor) };
}

async function main(): Promise<void> {
  const url = process.env.E2E_MYSQL_URL;
  if (!url) throw new Error("E2E_MYSQL_URL is not set");
  const server = parseMysqlUrl(url);
  migrate();
  closeStores();

  const root = await mysql.createConnection({ host: server.host, port: server.port, user: server.user, password: server.password });
  const settings: Record<string, string> = {};
  try {
    for (const store of SWITCHABLE) {
      const name = `e2e_${Number(process.env.PORT) || 3000}_${store}`;
      await root.query(`DROP DATABASE IF EXISTS ${name}`);
      await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      const target = new MysqlDb({ ...parseMysqlUrl(url, name), poolSize: 4 });
      try {
        await migrateDb(target, MIGRATIONS[store]());
        const writable = SqliteDb.open(storeFile(store));
        try { await addLazyColumns(store, writable); } finally { await writable.close(); }
        const source = SqliteDb.open(storeFile(store), { readOnly: true });
        try {
          const report = await copyStore({ store, source, target });
          if (!report.verify.ok) throw new Error(`the copy of the ${store} store differs: ${report.verify.differing.join(", ")}`);
        } finally { await source.close(); }
      } finally { await target.close(); }
      const at = new URL(url);
      at.pathname = "/" + name;
      settings[`PP_DB_${store.toUpperCase()}_URL`] = at.toString();
      settings[`PP_${store.toUpperCase()}_STORE`] = "data";
    }
    Object.assign(settings, await auditStore(url, root));
  } finally { await root.end(); }

  // The record of the switch goes into a folder of its own. By default it lies beside the identity store, which for a test run is the shared
  // temp folder: every later SQLite server with its database there would then refuse to start.
  const markers = fs.mkdtempSync(path.join(os.tmpdir(), "civic-e2e-mysql-"));
  settings.PP_STORE_CUTOVER_MARKER = path.join(markers, "store-cutover.json");
  settings.PP_AUDIT_CUTOVER_MARKER = path.join(markers, "audit-cutover.json"); // by default data/audit-cutover.json: never in the checkout
  Object.assign(process.env, settings);
  await import("../server");
}

main().catch((e) => { console.error("e2e MySQL server could not start: " + String((e as Error).message).replace(/\/\/[^@/\s]*@/g, "//***@")); process.exit(1); });
