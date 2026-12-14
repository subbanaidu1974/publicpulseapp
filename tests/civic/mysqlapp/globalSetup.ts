import crypto from "node:crypto";
import type { TestProject } from "vitest/node";
import { STORES, createDatabases, databaseName, dropDatabases } from "./databases";

export const MAX_WORKERS = Number(process.env.MYSQL_APP_WORKERS) || 4;

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const url = process.env.MYSQL_TEST_URL;
  if (!url) throw new Error("MYSQL_TEST_URL is not set (for example mysql://root:pp_root@127.0.0.1:3307; npm run db:mysql:up starts it)");
  const prefix = process.env.MYSQL_TEST_PREFIX || "pp_";
  const run = `${prefix}app_${crypto.randomBytes(4).toString("hex")}`;
  const names = Array.from({ length: MAX_WORKERS }, (_, w) => STORES.map((s) => databaseName(run, w + 1, s))).flat();
  try { await createDatabases(url, run, MAX_WORKERS); } catch (e) { await dropDatabases(url, names); throw e; }
  project.provide("mysqlRun", run);
  return () => dropDatabases(url, names);
}

declare module "vitest" { interface ProvidedContext { mysqlRun: string } }
