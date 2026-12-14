/**
 * Read performance of the issues store (S-268): finds the public and queue reads that scan a table, with and without the candidate indexes.
 *
 *   npx tsx scripts/read-perf.ts [rows]             default 200000 issues, SQLite in memory (CIVIC_DB is forced to :memory:)
 *   npx tsx scripts/read-perf.ts --mysql [rows]     the same on the MySQL server of MYSQL_TEST_URL, in a new database that is dropped afterwards
 *                                                   (name: MEASURE_DB_PREFIX, default pp_measure_, then a random part)
 *   ... --rebuttal-every=N                          one officer rebuttal in N issues (default 50)
 *
 * What it does, in this order:
 *  1. Fills an issues store (the real migrations; on MySQL the generated baseline) with INVENTED rows: about three events, one appeal in
 *     twenty, and one rebuttal in fifty per issue (--rebuttal-every), a few thousand villages. Nothing here is election or person data.
 *  2. Runs every hot read through `observeDb` (server/data/observe.ts, the slow query log of S-267) with a low threshold, so what it prints as
 *     "slow" is what the log would show: statement text with literals masked.
 *  3. Prints, per read, the query plan of the statement the read sent and the median of several runs.
 *  4. Creates the candidate indexes (server/civic/issues/readIndexes.ts) and prints the same again, before and after ANALYZE.
 *  5. Creates the officer_rebuttal index (REBUTTAL_INDEX, its MySQL form from upgrades.ts) on top and prints the same again.
 *
 * It measures this machine only. Numbers from a laptop are evidence for "this scans a table", not for production latency
 * (docs/backend/READ_PERFORMANCE.md). The MySQL account needs the right to create and drop a database.
 */
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";
import type { Db, Param } from "../server/data/types";

process.env.CIVIC_DB = ":memory:";
process.env.CIVIC_SLOW_QUERY_MS ??= "0";

const args = process.argv.slice(2);
const onMysql = args.includes("--mysql");
const rows = Math.max(1000, Number(args.find((a) => /^\d+$/.test(a))) || 200_000);
const every = Math.max(1, Number(args.find((a) => a.startsWith("--rebuttal-every="))?.split("=")[1]) || 50);

/** The database to measure, and how to remove it again. */
async function openStore(): Promise<{ raw: Db; label: string; drop: () => Promise<void> }> {
  if (!onMysql) {
    const { resetDbForTests, migrate } = await import("../server/civic/core");
    const { issuesDb } = await import("../server/civic/core/asyncBridge");
    await import("../server/civic/issues/service"); // registers the issues migrations
    resetDbForTests(); migrate();
    return { raw: issuesDb(), label: "SQLite in memory", drop: async () => undefined };
  }
  const url = process.env.MYSQL_TEST_URL;
  if (!url) throw new Error("--mysql needs MYSQL_TEST_URL");
  const { MysqlDb, migrate, parseMysqlUrl } = await import("../server/data");
  const { issuesMysqlMigrations } = await import("../server/data/schema/issues");
  const admin = new MysqlDb({ ...parseMysqlUrl(url, "mysql"), poolSize: 1 });
  const name = (process.env.MEASURE_DB_PREFIX || "pp_measure_") + "perf_" + crypto.randomBytes(5).toString("hex");
  await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const raw = new MysqlDb({ ...parseMysqlUrl(url, name), poolSize: 2 });
  const drop = async () => { await raw.close(); await admin.run(`DROP DATABASE ${name}`); await admin.close(); };
  try {
    await migrate(raw, issuesMysqlMigrations());
    const v = (await raw.get<{ v: string }>("SELECT VERSION() AS v"))!.v;
    return { raw, label: `MySQL ${v}, database ${name}`, drop };
  } catch (e) { await drop(); throw e; }
}

async function insert(db: Db, table: string, cols: string[], values: Param[][]): Promise<void> {
  for (let from = 0; from < values.length; from += 500) {
    const part = values.slice(from, from + 500);
    await db.run(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ${part.map(() => `(${cols.map(() => "?").join(",")})`).join(", ")}`, part.flat());
  }
}

async function measure(raw: Db, label: string): Promise<void> {
  const { IssueReads } = await import("../server/data/repos/issueReads");
  const { observeDb } = await import("../server/data/observe");
  const { READ_INDEXES, REBUTTAL_INDEX } = await import("../server/civic/issues/readIndexes");
  const { UPGRADES } = await import("../server/data/schema/upgrades");
  const REBUTTAL_INDEX_MYSQL = UPGRADES.issues.find((u) => u.sqlite === "issues_006_rebuttal_index")!.schema!;

  /* ---- invented volume ---- */
  const villages = Array.from({ length: 4000 }, (_, i) => "V-" + String(i).padStart(5, "0"));
  const cats = ["roads", "water", "power", "sanitation", "health", "schools", "transport", "welfare", "other"];
  const t0 = Date.UTC(2026, 0, 1);
  const iso = (n: number) => new Date(t0 + n * 60_000).toISOString();
  const id = (n: number, k: string) => crypto.createHash("sha1").update(k + n).digest("hex").slice(0, 32);
  const started = performance.now();
  const chunk = 5000;
  for (let from = 0; from < rows; from += chunk) {
    const issues: Param[][] = [], events: Param[][] = [], appeals: Param[][] = [], rebuttals: Param[][] = [];
    for (let n = from; n < Math.min(rows, from + chunk); n++) {
      const issue = id(n, "i");
      const moderation = n % 100 === 0 ? "held" : n % 333 === 0 ? "taken_down" : "ok";
      const status = ["Reported", "Verified", "Assigned", "InProgress", "Resolved", "Reopened"][n % 6];
      const village = villages[(n * 7) % villages.length], cat = cats[n % cats.length], dept = "Dept " + (n % 12);
      issues.push([issue, cat, "invented report " + n, village, dept, status, moderation, "pseud-" + (n % 50_000), iso(n), iso(n), iso(n + 60 * 24 * 3), 0, n % 40 === 0 ? "assisted" : "app", 0]);
      for (let e = 0; e < 3; e++) events.push([issue, e === 0 ? "reported" : "status", status, village, cat, dept, iso(n + e)]);
      if (n % 20 === 0) appeals.push([id(n, "a"), issue, "pseud-" + n, "invented", n % 40 === 0 ? "pending" : "decided", iso(n + 5)]);
      if (n % every === 0) rebuttals.push([id(n, "r"), issue, "officer-" + (n % 300), "invented answer", iso(n + 9)]);
    }
    await raw.tx(async (tx) => {
      await insert(tx, "issue", ["id", "category", "desc_en", "village_lgd", "department", "status", "moderation", "reporter_id", "created_at", "updated_at", "sla_due", "esc_level", "channel", "mod_escalated"], issues);
      await insert(tx, "issue_event", ["issue_id", "type", "status", "village_lgd", "category", "department", "at"], events);
      await insert(tx, "issue_appeal", ["id", "issue_id", "person_id", "reason", "status", "at"], appeals);
      await insert(tx, "officer_rebuttal", ["id", "issue_id", "officer_tag", "text", "at"], rebuttals);
    });
  }
  console.log(`filled ${rows} issues in ${Math.round(performance.now() - started)} ms (${label}, invented rows)\n`);

  /* ---- the reads, through the slow query log wrapper; `sent` keeps the statement a read sends, for its plan ---- */
  const sent: { sql: string; params?: Param[] }[] = [];
  const recording: Db = new Proxy(raw, {
    get(target, prop) {
      if (prop === "all") return (sql: string, params?: Param[]) => { sent.push({ sql, params }); return target.all(sql, params); };
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const slow: string[] = [];
  const reads = new IssueReads(observeDb(recording, { store: "issues", slowMs: 5, onSlow: (q) => slow.push(q.sql) }));
  const mid = id(Math.floor(rows / 2), "i");
  const midVillage = villages[(Math.floor(rows / 2) * 7) % villages.length];
  const lastSeq = Number((await raw.get<{ m: number }>("SELECT MAX(seq) AS m FROM issue_event"))!.m);
  const qs: { name: string; run: () => Promise<unknown> }[] = [
    { name: "public list, newest first", run: () => reads.publicList([], [], null) },
    { name: "public list, one village", run: () => reads.publicList(["i.village_lgd = ?"], [midVillage], null) },
    { name: "public list, a later page", run: () => reads.publicList([], [], { created: iso(Math.floor(rows / 2)), id: "ffffffff" }) },
    { name: "issue timeline (detail page)", run: () => reads.timeline(mid) },
    { name: "officer rebuttals of one issue", run: () => reads.rebuttalsOf(mid) },
    { name: "rebuttal time-tie check (on insert)", run: () => recording.all("SELECT 1 AS x FROM officer_rebuttal WHERE issue_id = ? AND at = ?", [mid, iso(0)]) },
    { name: "appeals of one issue", run: () => reads.appealsOf(mid) },
    { name: "moderation queue (held)", run: () => reads.heldPage("held", null, 50) },
    { name: "open queue by due date", run: () => reads.openQueue(0, 50) },
    { name: "public feed after the newest events", run: () => reads.feed(lastSeq - 100, 200) },
  ];

  const explain = async (q: { sql: string; params?: Param[] }): Promise<string> => {
    if (raw.engine === "sqlite") return (await raw.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q.sql, q.params)).map((r) => r.detail).join(" | ");
    const plan = await raw.all<{ table: string | null; type: string | null; key: string | null; rows: number | null; Extra: string | null }>("EXPLAIN FORMAT=TRADITIONAL " + q.sql, q.params);
    return plan.map((r) => `${r.table}: ${r.type} key=${r.key ?? "none"} rows=${r.rows} ${r.Extra ?? ""}`.trim()).join(" | ");
  };
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  async function pass(title: string): Promise<Map<string, number>> {
    console.log(`=== ${title} ===`);
    const out = new Map<string, number>();
    for (const q of qs) {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) { sent.length = 0; const t = performance.now(); await q.run(); times.push(performance.now() - t); }
      const m = median(times);
      out.set(q.name, m);
      console.log(`${q.name.padEnd(38)} ${m.toFixed(2).padStart(9)} ms   ${await explain(sent[0])}`);
    }
    return out;
  }
  const index = READ_INDEXES.map((sql) => { const m = /INDEX IF NOT EXISTS (\w+) ON (\w+)/.exec(sql)!; return { name: m[1], table: m[2], sql }; });
  const analyze = async () => { await raw.all(raw.engine === "sqlite" ? "ANALYZE" : "ANALYZE TABLE issue, issue_event, issue_appeal, officer_rebuttal"); };
  // The migration already made the indexes: take them away so "before" is the store as it was.
  for (const i of index) await raw.exec(raw.engine === "sqlite" ? `DROP INDEX IF EXISTS ${i.name}` : `DROP INDEX ${i.name} ON ${i.table}`);
  await raw.exec(raw.engine === "sqlite" ? "DROP INDEX IF EXISTS officer_rebuttal_issue" : "DROP INDEX officer_rebuttal_issue ON officer_rebuttal").catch(() => undefined);
  if (raw.engine === "mysql") await analyze(); // MySQL keeps statistics of its own; refresh them so "before" is not judged on an empty table
  const before = await pass("before: no candidate index");
  console.log("\nslow query log at 5 ms (statement text, literals masked):");
  for (const s of [...new Set(slow)].slice(0, 12)) console.log("  " + s.slice(0, 160) + (s.length > 160 ? " ..." : ""));
  slow.length = 0;

  for (const i of index) await raw.exec(raw.engine === "sqlite" ? i.sql : i.sql.replace("IF NOT EXISTS ", ""));
  const fresh = await pass("after: candidate indexes created, statistics not refreshed");
  await analyze();
  const after = await pass("after: candidate indexes created and ANALYZE run");
  // what the index costs a write: 2000 rebuttals inserted in one transaction each way
  const writes = async (tag: string) => { const t = performance.now(); await raw.tx((tx) => insert(tx, "officer_rebuttal", ["id", "issue_id", "officer_tag", "text", "at"], Array.from({ length: 2000 }, (_, n) => [id(n, tag), id(n, "i"), "officer-x", "invented answer", iso(n)]))); const ms = performance.now() - t; await raw.run("DELETE FROM officer_rebuttal WHERE officer_tag = 'officer-x'"); return ms; };
  const writeWithout = await writes("w0");
  const t = performance.now();
  await raw.exec(raw.engine === "sqlite" ? REBUTTAL_INDEX : REBUTTAL_INDEX_MYSQL);
  const built = performance.now() - t;
  const writeWith = await writes("w1");
  await analyze();
  const last = await pass("after: officer_rebuttal index too");
  console.log(`\nofficer_rebuttal: ${Math.ceil(rows / every)} rows; index built in ${built.toFixed(0)} ms; 2000 inserts ${writeWithout.toFixed(0)} ms without, ${writeWith.toFixed(0)} ms with`);
  console.log("\nbefore -> after -> after ANALYZE -> with the rebuttal index (median of 7 runs, ms):");
  for (const q of qs) console.log(`  ${q.name.padEnd(38)} ${before.get(q.name)!.toFixed(2).padStart(9)} -> ${fresh.get(q.name)!.toFixed(2).padStart(9)} -> ${after.get(q.name)!.toFixed(2).padStart(9)} -> ${last.get(q.name)!.toFixed(2).padStart(9)}`);
}

async function main(): Promise<void> {
  const { raw, label, drop } = await openStore();
  try { await measure(raw, label); } finally { await drop(); }
}

main().catch((e) => { console.error(e); process.exit(1); });
