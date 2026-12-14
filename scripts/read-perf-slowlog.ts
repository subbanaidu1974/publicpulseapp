/**
 * Index review of the issues store from MySQL's own slow query log (S-268).
 *
 *   npx tsx scripts/read-perf-slowlog.ts [rows]        default 200000 invented issues
 *
 * It starts a container of its own from the LOCAL image mysql:8.4 (--pull never), pp-slowlog-mysql on 127.0.0.1:3351 (change with SLOWLOG_PREFIX
 * and SLOWLOG_PORT), and removes it at the end. The log is turned on only there, never on a server somebody else uses. It refuses to run if a
 * container of that name exists. The load is the application's own read functions (and me-too writes) against the issues store on that server,
 * SLOWLOG_WORKERS (8) at a time for LOAD_SECONDS (60); long_query_time is 0, so the log holds every statement and nothing fast is hidden.
 * The report groups the log by statement (literals removed): calls, time, rows examined and sent, and the plan of one example.
 * Laptop numbers from invented rows.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Param } from "../server/data/types";

process.env.CIVIC_DB = ":memory:";
const { MysqlDb, migrate, parseMysqlUrl } = await import("../server/data");
const { issuesMysqlMigrations } = await import("../server/data/schema/issues");
const { useStoreDb, clearSwitchedStores } = await import("../server/civic/core/switchedStores");
const { ensureGeoAsync } = await import("../server/civic/geo/service");
const { listIssues, publicIssue, feedPage, exportRowsAsync } = await import("../server/civic/issues/public");
const { grantRoleAsync, officerQueue, departmentMetrics, meToo } = await import("../server/civic/issues/service");
const { IssueReads } = await import("../server/data/repos/issueReads");
const { IssueCore } = await import("../server/data/repos/issueCore");
const { IssueSweep } = await import("../server/data/repos/issueSweep");
const { CATEGORY_LIST } = await import("../server/civic/issues/categories");
const { UPGRADES } = await import("../server/data/schema/upgrades");
type MyDb = InstanceType<typeof MysqlDb>;

const rows = Math.max(1000, Number(process.argv[2]) || 200_000);
const name = `${process.env.SLOWLOG_PREFIX || "pp-slowlog"}-mysql`;
const port = Number(process.env.SLOWLOG_PORT) || 3351;
const seconds = Number(process.env.LOAD_SECONDS) || 60;
const workers = Number(process.env.SLOWLOG_WORKERS) || 8;
const password = crypto.randomBytes(12).toString("hex");
const DB = "pp_slowlog_review";
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const url = (db = "mysql") => `mysql://root:${password}@127.0.0.1:${port}/${db}`;
const round = (n: number) => Math.round(n * 100) / 100;
const step = (s: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

const VILLAGES = Array.from({ length: 4000 }, (_x, i) => "V-" + String(i).padStart(5, "0"));
const CATS = CATEGORY_LIST.map((c) => c.id);
const STATUSES = ["Reported", "Verified", "Assigned", "InProgress", "Resolved", "Reopened", "Confirmed"];
/** The villages of the demo geography, which the unit filters accept; one issue in twenty is in one of them, the rest in 4,000 invented villages. */
const real: { village: string; mandal: string | null }[] = [];
const T0 = Date.UTC(2026, 0, 1);
const iso = (n: number) => new Date(T0 + n * 60_000).toISOString();
const id = (n: number, k = "i") => crypto.createHash("sha1").update(k + n).digest("hex").slice(0, 32);

async function insert(db: MyDb, table: string, cols: string[], values: Param[][]): Promise<void> {
  for (let from = 0; from < values.length; from += 1000) {
    const part = values.slice(from, from + 1000);
    await db.run(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${part.map(() => `(${cols.map(() => "?").join(",")})`).join(",")}`, part.flat());
  }
}

/** About three events an issue, one appeal in twenty, one moderation decision in a hundred, one rebuttal in fifty, support on one in three. */
async function seed(db: MyDb): Promise<void> {
  for (let from = 0; from < rows; from += 5000) {
    const issues: Param[][] = [], events: Param[][] = [], appeals: Param[][] = [], actions: Param[][] = [], rebuttals: Param[][] = [], support: Param[][] = [];
    for (let n = from; n < Math.min(rows, from + 5000); n++) {
      const issue = id(n), village = n % 20 === 1 ? real[Math.floor(n / 20) % real.length].village : VILLAGES[(n * 7) % VILLAGES.length], cat = CATS[n % CATS.length], dept = "Dept " + (n % 12), status = STATUSES[n % STATUSES.length];
      const moderation = n % 100 === 0 ? "held" : n % 333 === 0 ? "taken_down" : "ok";
      // a confirmation window stays on the row after it closed; one report in twenty still holds an exact GPS point
      const deadline = status === "Resolved" || status === "Confirmed" ? iso(n + 4320) : null, gps = n % 20 === 0;
      issues.push([issue, cat, "invented report " + n, village, dept, status, moderation, moderation === "ok" ? null : "accusation", "pseud-" + (n % 50_000), iso(n), iso(n), iso(n + 4320), 0, n % 40 === 0 ? "assisted" : "app", 0, deadline, gps ? "invented" : null, gps ? iso(n + 43_200) : null]);
      for (let e = 0; e < 3; e++) events.push([issue, e === 0 ? "reported" : "status", status, village, cat, dept, iso(n + e)]);
      if (n % 20 === 0) appeals.push([id(n, "a"), issue, "pseud-" + n, "invented", n % 40 === 0 ? "pending" : "decided", iso(n + 5)]);
      if (n % 100 === 0) actions.push([id(n, "m"), issue, "mod-" + (n % 9), n % 200 === 0 ? "approve" : "reject", iso(n + 6)]);
      if (n % 50 === 0) rebuttals.push([id(n, "r"), issue, "officer-" + (n % 300), "invented answer", iso(n + 9), "a-" + (n % 300)]);
      if (n % 3 === 0) for (let s = 0; s < 1 + (n % 4); s++) support.push([issue, "supp-" + s + "-" + (n % 20_000), iso(n + 2), 0]);
    }
    await insert(db, "issue", ["id", "category", "desc_en", "village_lgd", "department", "status", "moderation", "moderation_reason", "reporter_id", "created_at", "updated_at", "sla_due", "esc_level", "channel", "mod_escalated", "confirm_deadline", "gps_enc", "gps_exact_until"], issues);
    await insert(db, "issue_event", ["issue_id", "type", "status", "village_lgd", "category", "department", "at"], events);
    await insert(db, "issue_appeal", ["id", "issue_id", "person_id", "reason", "status", "at"], appeals);
    await insert(db, "moderation_action", ["id", "issue_id", "actor_id", "decision", "at"], actions);
    await insert(db, "officer_rebuttal", ["id", "issue_id", "officer_tag", "text", "at", "author_id"], rebuttals);
    await insert(db, "issue_me_too", ["issue_id", "person_id", "at", "self"], support);
  }
  await db.exec("ANALYZE TABLE issue, issue_event, issue_appeal, moderation_action, officer_rebuttal, issue_me_too");
}

/** [name, weight, one call]. The weights are a guess at a public-heavy mix; no traffic has been measured. */
function mix(db: MyDb, officer: string): [string, number, () => Promise<unknown>][] {
  const reads = new IssueReads(db), core = new IssueCore(db), sweeps = new IssueSweep(db);
  const pick = () => Math.floor(Math.random() * rows);
  const village = () => real[pick() % real.length].village;
  const anyIssue = () => id(pick());
  let cursor: string | undefined;
  return [
    ["public list", 200, async () => { cursor = (await listIssues({})).next_cursor ?? undefined; }],
    ["public list, next page", 80, () => listIssues({ cursor })],
    ["public list, village", 100, () => listIssues({ village: village() })],
    ["public list, village and category", 40, () => listIssues({ village: village(), category: CATS[pick() % CATS.length] })],
    ["public list, mandal", 30, () => listIssues({ mandal: real[pick() % real.length].mandal ?? undefined })],
    ["public list, category", 40, () => listIssues({ category: CATS[pick() % CATS.length] })],
    ["public list, status", 40, () => listIssues({ status: "Assigned" })],
    ["public list, text search", 5, () => listIssues({ q: "report " + pick() })],
    ["issue page", 200, () => publicIssue(anyIssue()).catch(() => undefined)], // a held issue answers 404
    ["feed, recent", 100, () => feedPage({ since: rows * 3 - 200 })],
    ["feed, from the start", 20, () => feedPage({})],
    ["officer queue", 30, () => officerQueue(officer, 100)],
    ["moderation queue", 20, () => reads.heldPage("held", null, 101)],
    ["moderation counts", 3, () => reads.moderationCounts(iso(rows - 10_000))],
    ["export", 3, () => exportRowsAsync({})],
    ["report: merge candidates", 40, () => core.openCandidates(village(), CATS[pick() % CATS.length])],
    ["me too", 60, () => meToo(anyIssue(), "load-" + pick())],
    ["officer's rebuttals", 10, () => reads.rebuttalsByTag("officer-" + (pick() % 300))],
    ["sweep reads", 3, async () => { const t = iso(3000); await sweeps.dueConfirmations(t); await sweeps.overdue(t); await sweeps.purgeExactGps(t); }],
    ["department metrics", 1, () => departmentMetrics()],
  ];
}

/** Median of 7 runs of the statements the three indexes of issues_008 serve, without and with each, and the plan with it. */
async function indexChecks(db: MyDb): Promise<object[]> {
  const ddl = UPGRADES.issues.find((u) => u.sqlite === "issues_008_sweep_indexes")!.schema!.split("\n");
  const t = iso(3000);
  const checks: [string, string, string, Param[]][] = [
    ["issue_confirm_due", "issue", "SELECT * FROM issue WHERE status = 'Resolved' AND confirm_deadline <= ? ORDER BY confirm_deadline, id", [t]],
    ["issue_gps_expiry", "issue", "UPDATE issue SET gps_enc = NULL, gps_exact_until = NULL WHERE gps_enc IS NOT NULL AND gps_exact_until <= ?", [t]],
    ["officer_rebuttal_tag", "officer_rebuttal", "SELECT text, at FROM officer_rebuttal WHERE officer_tag = ? ORDER BY at DESC LIMIT 5", ["officer-7"]],
  ];
  const time = async (sql: string, params: Param[]) => {
    const ms: number[] = [];
    for (let i = 0; i < 7; i++) { const from = performance.now(); if (sql.startsWith("UPDATE")) await db.run(sql, params); else await db.all(sql, params); ms.push(performance.now() - from); }
    return round(ms.sort((a, b) => a - b)[3]);
  };
  const out = [];
  for (const [index, table, sql, params] of checks) {
    await db.exec(`DROP INDEX ${index} ON ${table}; ANALYZE TABLE ${table}`);
    const withoutMs = await time(sql, params);
    await db.exec(ddl.find((d) => d.includes(` ${index} `))! + `\nANALYZE TABLE ${table}`);
    const plan = (await db.all<Record<string, unknown>>("EXPLAIN FORMAT=TRADITIONAL " + sql, params)).map((r) => `${r.type} key=${r.key ?? "-"} rows=${r.rows}`);
    out.push({ index, withoutMs, withMs: await time(sql, params), plan });
  }
  return out;
}

const shape = (sql: string) => sql.replace(/'(?:[^'\\]|\\.|'')*'/g, "?").replace(/\b\d+(\.\d+)?\b/g, "?").replace(/\?(\s*,\s*\?)+/g, "?..").replace(/\s+/g, " ").trim();

async function main(): Promise<void> {
  if (docker("ps", "-a", "--format", "{{.Names}}").split(/\s+/).includes(name)) throw new Error(`container ${name} already exists: remove it or set SLOWLOG_PREFIX`);
  const open: MyDb[] = [];
  const connect = (db: string, poolSize: number) => { const d = new MysqlDb({ ...parseMysqlUrl(url(db)), poolSize }); open.push(d); return d; };
  try {
    docker("run", "-d", "--pull", "never", "--name", name, "-p", `127.0.0.1:${port}:3306`, "-e", `MYSQL_ROOT_PASSWORD=${password}`, "mysql:8.4");
    for (let i = 0; ; i++) {
      const db = new MysqlDb({ ...parseMysqlUrl(url()), poolSize: 1 });
      try { await db.get("SELECT 1 AS x"); break; } catch (e) { if (i > 180) throw e; await sleep(1000); } finally { await db.close(); }
    }
    const admin = connect("mysql", 1);
    await admin.exec(`CREATE DATABASE ${DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    const setup = connect(DB, 2);
    await migrate(setup, issuesMysqlMigrations());
    step(`seeding ${rows} issues`);
    useStoreDb("issues", setup);
    await ensureGeoAsync(); // the demo geography, in the issues store as after a cutover
    const units = new Map((await setup.all<{ lgd: string; level: string; parent: string | null }>("SELECT lgd_code AS lgd, level, parent_lgd AS parent FROM admin_unit")).map((u) => [u.lgd, u]));
    for (const u of units.values()) if (u.level === "village") real.push({ village: u.lgd, mandal: u.parent && units.get(u.parent)?.level === "mandal" ? u.parent : null });
    await seed(setup);
    const version = (await setup.get<{ v: string }>("SELECT VERSION() AS v"))!.v;

    await admin.exec("SET GLOBAL log_output = 'TABLE'");
    await admin.exec("SET GLOBAL long_query_time = 0"); // taken by connections opened from here on
    await admin.exec("SET GLOBAL slow_query_log = ON");
    const app = connect(DB, 10);
    useStoreDb("issues", app);
    const officer = "load-officer";
    await grantRoleAsync(officer, "officer", null, null);
    const ops = mix(app, officer);
    const total = ops.reduce((a, o) => a + o[1], 0);
    const done: Record<string, { calls: number; errors: number; firstError?: string }> = {};
    const run = async (label: string, call: () => Promise<unknown>) => {
      const d = (done[label] ??= { calls: 0, errors: 0 });
      d.calls++;
      try { await call(); } catch (e) { d.errors++; d.firstError ??= (e as Error).message.slice(0, 200); }
    };
    step("every operation once");
    for (const [label, , call] of ops) await run(label, call);
    step(`load: ${workers} callers for ${seconds} s`);
    const end = performance.now() + seconds * 1000;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (performance.now() < end) {
        let r = Math.random() * total;
        const [label, , call] = ops.find((o) => (r -= o[1]) < 0)!;
        await run(label, call);
      }
    }));
    await admin.exec("SET GLOBAL slow_query_log = OFF");

    step("reading the log");
    const log = await admin.all<{ q: string; us: number; examined: number; sent: number }>(
      `SELECT CONVERT(sql_text USING utf8mb4) AS q, TIME_TO_SEC(query_time) * 1000000 + MICROSECOND(query_time) AS us, rows_examined AS examined, rows_sent AS sent FROM mysql.slow_log WHERE db = '${DB}'`);
    const groups = new Map<string, { sample: string; us: number[]; examined: number; sent: number }>();
    for (const e of log) {
      const k = shape(e.q);
      const g = groups.get(k) ?? groups.set(k, { sample: e.q, us: [], examined: 0, sent: 0 }).get(k)!;
      g.us.push(Number(e.us)); g.examined += Number(e.examined); g.sent += Number(e.sent);
    }
    const statements = [];
    for (const [sql, g] of [...groups].sort((a, b) => b[1].us.reduce((x, y) => x + y, 0) - a[1].us.reduce((x, y) => x + y, 0))) {
      const ms = g.us.map((u) => u / 1000).sort((a, b) => a - b);
      let plan: string[] | undefined;
      if (/^\s*(SELECT|UPDATE|DELETE)\b/i.test(g.sample)) {
        plan = (await setup.all<Record<string, unknown>>("EXPLAIN FORMAT=TRADITIONAL " + g.sample).catch(() => []))
          .map((r) => `${r.table}: ${r.type} key=${r.key ?? "-"} rows=${r.rows}${r.Extra ? ` (${r.Extra})` : ""}`);
      }
      statements.push({ calls: ms.length, totalMs: Math.round(ms.reduce((a, b) => a + b, 0)), p50: round(ms[Math.floor(ms.length / 2)]), p95: round(ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))]), maxMs: round(ms[ms.length - 1]), examinedPerCall: Math.round(g.examined / ms.length), sentPerCall: Math.round(g.sent / ms.length), sql: sql.slice(0, 400), plan });
    }
    console.log(JSON.stringify({ at: new Date().toISOString(), mysql: version, rows, villages: real.length, workers, seconds, logged: log.length, operations: done, indexChecks: await indexChecks(setup), statements }, null, 1));
  } finally {
    clearSwitchedStores();
    try { docker("rm", "-f", "-v", name); } catch { /* never started */ }
    await Promise.race([Promise.all(open.map((d) => d.close().catch(() => undefined))), sleep(3000)]);
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
