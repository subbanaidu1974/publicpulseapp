/**
 * Every suite that runs on both engines, on MySQL (S-271):   MYSQL_TEST_URL=mysql://root:pp_root@127.0.0.1:3307 npm run test:mysql
 *
 * It runs tests/backend and the civic suites that take MYSQL_TEST_URL, one file at a time (they create and drop their own throw-away databases),
 * then lists any `pp_*` database a suite left behind. `npm run db:mysql:up` starts the local server. Extra arguments go to vitest.
 *
 * This is NOT "the whole test suite on MySQL". The application itself still runs on the SQLite stores; only the repositories already ported are
 * exercised against MySQL here. What does not run on MySQL yet is listed in docs/backend/MYSQL_SUITES.md.
 */
import { spawnSync } from "node:child_process";
import { MysqlDb, parseMysqlUrl } from "../server/data";

const url = process.env.MYSQL_TEST_URL;
if (!url) { console.error("MYSQL_TEST_URL is not set (for example mysql://root:pp_root@127.0.0.1:3307; npm run db:mysql:up starts it)."); process.exit(2); }

const files = ["tests/backend", "tests/civic/jobs.lease.test.ts"];
const r = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["vitest", "run", ...files, "--no-file-parallelism", ...process.argv.slice(2)], { stdio: "inherit", env: process.env, shell: process.platform === "win32" });

const c = parseMysqlUrl(url);
const admin = new MysqlDb({ host: c.host, port: c.port, user: c.user, password: c.password, database: "information_schema", poolSize: 1 });
try {
  const left = (await admin.all<{ n: string }>("SELECT schema_name AS n FROM information_schema.schemata WHERE schema_name LIKE 'pp\\_%' ORDER BY schema_name")).map((x) => x.n);
  if (left.length) { console.error(`databases left behind (${left.length}): ${left.join(", ")}`); if (process.env.MYSQL_TEST_STRICT_LEAKS === "1") r.status = r.status || 3; }
  else console.log("no pp_* databases left behind");
} finally { await admin.close(); }
process.exit(r.status ?? 1);
