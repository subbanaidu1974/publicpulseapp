/**
 * S-274 measurements on synthetic volume in throwaway databases: (1) EXPLAIN and timing of the hottest survey and history queries,
 * with and without an index on the response tables' survey_id, (2) connection pool size under concurrent spends and reads,
 * (3) id columns as VARCHAR(36), CHAR(36) or BINARY(16), (4) EXPLAIN, timing and pool size for the hot paths of the identity and issues stores,
 * called through the real repositories ("identity" and "issues", S-274). All rows are generated junk; nothing here is election or citizen data.
 * Usage: MEASURE_MYSQL_URL=mysql://user:pass@127.0.0.1:3307 npx tsx scripts/measure-capacity.ts [explain,pool,ids,identity,issues]
 * It creates databases with the prefix MEASURE_DB_PREFIX (default pp_measure_) and drops them at the end.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";

process.env.CIVIC_DB = ":memory:";
const { surveyMysqlDdl } = await import("./survey-schema-lib");
const { getStore } = await import("../server/civic/core/stores");
const { migrate, MysqlDb, parseMysqlUrl, SqliteDb } = await import("../server/data");
const { surveyMysqlMigrations } = await import("../server/data/schema/survey");
const { buildHistory } = await import("../server/history/store");
const { SurveyResponseStore } = await import("../server/data/repos/surveyResponses");
type Db = import("../server/data").Db;
type Param = import("../server/data").Param;

const url = process.env.MEASURE_MYSQL_URL;
if (!url) { console.error("set MEASURE_MYSQL_URL"); process.exit(1); }
const parts = (process.argv[2] || "explain,pool,ids,identity,issues").split(",");
const u = parseMysqlUrl(url);
const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
const made: string[] = [];
const open: Db[] = [];
async function database(): Promise<string> {
  const name = (process.env.MEASURE_DB_PREFIX || "pp_measure_") + crypto.randomBytes(4).toString("hex");
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4`); made.push(name); return name;
}
const connect = (name: string, poolSize = 4) => { const db = new MysqlDb({ ...parseMysqlUrl(url!, name), poolSize }); open.push(db); return db; };
const hex = (n = 16) => crypto.randomBytes(n).toString("hex");
const round = (n: number) => Math.round(n * 100) / 100;
const quantile = (ms: number[], q: number) => round([...ms].sort((a, b) => a - b)[Math.min(ms.length - 1, Math.floor(q * ms.length))]);

async function insert(db: Db, table: string, cols: string[], n: number, row: (i: number) => Param[], batch = 500) {
  const one = "(" + cols.map(() => "?").join(",") + ")";
  await db.tx(async (tx) => {
    for (let i = 0; i < n; i += batch) {
      const rows = Array.from({ length: Math.min(batch, n - i) }, (_x, k) => row(i + k));
      await tx.run(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${rows.map(() => one).join(",")}`, rows.flat());
    }
  });
}

const SURVEYS = 200, RESPONSES = 200_000, POLLS = 2000, DONE = 200_000;
const RESPONSE_COLS = ["id", "survey_id", "answers", "age_band", "gender", "tier", "quality", "mandal"];
const answers = JSON.stringify({ q1: "a", q2: ["b", "c"], q3: "4", note: "x".repeat(120) });
const responseRow = (i: number): Param[] => [hex(), "syn-" + (i % SURVEYS), answers, "NA", "NA", "T1", "normal", "m" + (i % 40)];

async function seedSurvey(db: Db) {
  await insert(db, "surveys", ["id", "creator_pseudonym", "creator_org_kind", "topic_class", "title_en", "status", "scope_state", "opens_at", "closes_at", "wording_hash", "created_at", "registered_at"], SURVEYS,
    (i) => ["syn-" + i, "p" + (i % 20), "government", "issue_service", "synthetic " + i, i % 10 ? "closed" : "open", "AP", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "h", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  await insert(db, "survey_response", RESPONSE_COLS, RESPONSES, responseRow);
  await insert(db, "spent_token", ["survey_id", "token_hash"], RESPONSES, (i) => ["syn-" + (i % SURVEYS), hex(32)]);
  await insert(db, "bpoll_polls", ["id", "title_en", "questions_json", "status", "created_by_pseudonym", "opened_at"], POLLS,
    (i) => ["poll-" + i, "synthetic", "[]", i % 200 ? "closed" : "open", "p", new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()]);
  await insert(db, "bpoll_done", ["poll_id", "pseudonym"], DONE, (i) => ["poll-" + (i % POLLS), hex(32)]);
}

const SURVEY_QUERIES: [string, string, Param[]][] = [
  ["responses of one survey (count)", "SELECT COUNT(*) AS c FROM survey_response WHERE survey_id = ?", ["syn-7"]],
  ["responses of one survey (figures)", "SELECT answers, age_band, gender, tier, quality, mandal FROM survey_response WHERE survey_id = ?", ["syn-7"]],
  ["admin response counts, 200 surveys", "SELECT s.id, (SELECT COUNT(*) FROM survey_response r WHERE r.survey_id = s.id) AS app, (SELECT COUNT(*) FROM survey_response_assisted a WHERE a.survey_id = s.id) AS assisted FROM surveys s WHERE s.status <> 'draft' ORDER BY s.opens_at DESC, s.id LIMIT 500", []],
  ["spent token lookup", "SELECT 1 AS x FROM spent_token WHERE survey_id = ? AND token_hash = ?", ["syn-7", "nope"]],
  ["query budget read", "SELECT n FROM survey_query_budget WHERE day = ? AND survey_id = ? AND bucket = ?", ["2026-01-01", "syn-7", "g"]],
  ["surveys due to close", "SELECT id, status FROM surveys WHERE status IN ('open','approved','in_review') AND closes_at <= ?", ["2026-03-01T00:00:00.000Z"]],
  ["poll answers (count)", "SELECT COUNT(*) AS c FROM bpoll_done WHERE poll_id = ?", ["poll-7"]],
  ["open polls", "SELECT id FROM bpoll_polls WHERE status = 'open' AND opened_at <= ? ORDER BY opened_at, id", ["2027-01-01T00:00:00.000Z"]],
  ["100 newest polls", "SELECT id FROM bpoll_polls ORDER BY opened_at DESC LIMIT 100", []],
];

async function timeQueries(db: Db, engine: "mysql" | "sqlite", queries: [string, string, Param[]][], runs: number) {
  const out: Record<string, unknown> = {};
  for (const [label, sql, params] of queries) {
    const plan = engine === "mysql"
      ? (await db.all<Record<string, unknown>>("EXPLAIN " + sql, params)).map((r) => `${r.table}: ${r.type} key=${r.key ?? "-"} rows=${r.rows}${r.Extra ? ` (${r.Extra})` : ""}`)
      : (await db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, params)).map((r) => r.detail);
    const slow = label.startsWith("admin");
    const ms: number[] = [];
    for (let i = 0; i < (slow ? 3 : runs); i++) { const t = performance.now(); await db.all(sql, params); ms.push(performance.now() - t); }
    out[label] = { p50: quantile(ms, 0.5), max: quantile(ms, 1), runs: ms.length, plan };
  }
  return out;
}

async function explain(tmp: string) {
  const name = await database();
  const my = connect(name);
  await migrate(my, surveyMysqlMigrations(surveyMysqlDdl()));
  const lite = SqliteDb.open(path.join(tmp, "survey.db"));
  const objects = getStore("survey").prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END").all() as { sql: string }[];
  for (const o of objects) await lite.exec(o.sql + ";");
  const result: Record<string, unknown> = {};
  for (const [engine, db] of [["mysql", my], ["sqlite", lite]] as const) {
    const drop = async () => { try { await db.exec(engine === "mysql" ? "DROP INDEX idx_survey_response_survey ON survey_response" : "DROP INDEX idx_survey_response_survey"); } catch { /* not there */ } };
    await drop();
    await seedSurvey(db);
    if (engine === "mysql") await db.all("ANALYZE TABLE surveys, survey_response, spent_token, bpoll_polls, bpoll_done");
    const write = async () => { const t = performance.now(); await insert(db, "survey_response", RESPONSE_COLS, 20_000, responseRow); return Math.round(performance.now() - t); };
    const writeWithout = await write();
    const without = await timeQueries(db, engine, SURVEY_QUERIES, 30);
    const t = performance.now();
    await db.exec(engine === "mysql" ? "CREATE INDEX idx_survey_response_survey ON survey_response (survey_id(190))" : "CREATE INDEX idx_survey_response_survey ON survey_response (survey_id)");
    const createMs = Math.round(performance.now() - t);
    if (engine === "mysql") await db.all("ANALYZE TABLE survey_response");
    const writeWith = await write();
    const withIndex = await timeQueries(db, engine, SURVEY_QUERIES.slice(0, 3), 30);
    result[engine] = { insert20kMs: { without: writeWithout, withIndex: writeWith }, createIndexMs: createMs, without, withIndex };
  }

  const hname = await database();
  const h = connect(hname);
  await buildHistory({ db: h });
  const COPIES = 20;
  for (let k = 1; k <= COPIES; k++) {
    await h.run("INSERT INTO elections (id, state, year, type, boundary_version, comparability, provenance, seats, `rows`) SELECT CONCAT('syn', ?, '-', id), CONCAT('S', ?), year, type, boundary_version, comparability, 'synthetic', seats, `rows` FROM elections WHERE id NOT LIKE 'syn%'", [k, k]);
    await h.run("INSERT INTO results (election_id, ac_no, ac_name, candidate, party, party_code, votes, position, share_pct, is_nota, margin, valid_votes, electors) SELECT CONCAT('syn', ?, '-', election_id), ac_no, 'synthetic', 'synthetic', party, party_code, votes, position, share_pct, is_nota, margin, valid_votes, electors FROM results WHERE election_id NOT LIKE 'syn%'", [k]);
  }
  await h.all("ANALYZE TABLE elections, results, office_holders, dataset_revisions");
  const one = (await h.get<{ id: string }>("SELECT id FROM elections WHERE state = 'AP' AND type = 'assembly' ORDER BY year DESC LIMIT 1"))!.id;
  const HISTORY_QUERIES: [string, string, Param[]][] = [
    ["seat results", "SELECT candidate, votes FROM results WHERE election_id = ? AND ac_no = ? ORDER BY position, votes DESC", [one, 7]],
    ["party seats over time, one state", "SELECT e.id, SUM(CASE WHEN r.position = 1 THEN 1 ELSE 0 END) AS won, COUNT(*) AS contested, SUM(r.votes) AS votes FROM results r JOIN elections e ON e.id = r.election_id WHERE r.party_code = ? AND (? IS NULL OR e.state = ?) GROUP BY e.id ORDER BY e.year", ["TDP", "AP", "AP"]],
    ["elections list", "SELECT id FROM elections WHERE (? IS NULL OR state = ?) ORDER BY year, state, type", ["AP", "AP"]],
    ["office holders on a date", "SELECT slot_id FROM office_holders WHERE start_date <= ? AND ((end_date IS NULL AND current = 1) OR end_date > ?) ORDER BY state, role, person", ["2026-06-01", "2026-06-01"]],
    ["latest revision per dataset", "SELECT r.* FROM dataset_revisions r JOIN (SELECT dataset, MAX(id) AS id FROM dataset_revisions GROUP BY dataset) m ON m.id = r.id ORDER BY r.dataset", []],
  ];
  result.history = { resultRows: Number((await h.get<{ n: number }>("SELECT COUNT(*) AS n FROM results"))!.n), queries: await timeQueries(h, "mysql", HISTORY_QUERIES, 30) };
  await lite.close();
  return result;
}

async function pool() {
  const name = await database();
  const setup = connect(name);
  await migrate(setup, surveyMysqlMigrations(surveyMysqlDdl()));
  await insert(setup, "spent_token", ["survey_id", "token_hash"], 20_000, (i) => ["syn-" + (i % 20), "seed-" + i]);
  const CONCURRENCY = 64, OPS = 4000;
  const run = async (size: number) => {
    const db = connect(name, size);
    const measure = async (op: (i: number) => Promise<unknown>) => {
      const ms: number[] = []; let next = 0; const t0 = performance.now();
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => { while (next < OPS) { const i = next++; const t = performance.now(); await op(i); ms.push(performance.now() - t); } }));
      return { opsPerSec: Math.round(OPS / ((performance.now() - t0) / 1000)), p50: quantile(ms, 0.5), p95: quantile(ms, 0.95) };
    };
    const spend = await measure(() => db.tx(async (tx) => { const s = new SurveyResponseStore(tx); const t = hex(); await s.spend("syn-1", t); await s.journal(t, "x".repeat(600)); }));
    const read = await measure((i) => db.get("SELECT 1 AS x FROM spent_token WHERE survey_id = ? AND token_hash = ?", ["syn-" + (i % 20), "seed-" + i]));
    return { poolSize: size, spend, read };
  };
  const rounds = [];
  for (let r = 0; r < 2; r++) for (const size of [1, 2, 4, 8, 16]) rounds.push({ round: r + 1, ...(await run(size)) });
  return { concurrency: CONCURRENCY, opsPerStep: OPS, rounds };
}

async function ids() {
  const name = await database();
  const db = connect(name);
  const N = 200_000;
  const keys = Array.from({ length: N }, () => crypto.randomUUID());
  const variants: [string, string, (k: string) => Param][] = [
    ["VARCHAR(36) utf8mb4_bin", "VARCHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin", (k) => k],
    ["CHAR(36) ascii_bin", "CHAR(36) CHARACTER SET ascii COLLATE ascii_bin", (k) => k],
    ["BINARY(16)", "BINARY(16)", (k) => Buffer.from(k.replace(/-/g, ""), "hex") as unknown as Param],
  ];
  const out = [];
  for (let v = 0; v < variants.length; v++) {
    const [label, type, enc] = variants[v];
    await db.exec(`CREATE TABLE t${v} (id ${type} NOT NULL PRIMARY KEY, ref ${type} NOT NULL, payload VARCHAR(100) NOT NULL, KEY (ref)) ENGINE=InnoDB;`);
    const t0 = performance.now();
    await insert(db, `t${v}`, ["id", "ref", "payload"], N, (i) => [enc(keys[i]), enc(keys[i % 1000]), "x".repeat(100)], 1000);
    const insertMs = Math.round(performance.now() - t0);
    await db.all(`ANALYZE TABLE t${v}`);
    const size = (await db.get<{ d: number; i: number }>("SELECT DATA_LENGTH AS d, INDEX_LENGTH AS i FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?", [name, `t${v}`]))!;
    const lookups: number[] = [], ranges: number[] = [];
    for (let i = 0; i < 2000; i++) { const t = performance.now(); await db.get(`SELECT payload FROM t${v} WHERE id = ?`, [enc(keys[(i * 97) % N])]); lookups.push(performance.now() - t); }
    for (let i = 0; i < 200; i++) { const t = performance.now(); await db.get(`SELECT COUNT(*) AS c FROM t${v} WHERE ref = ?`, [enc(keys[i])]); ranges.push(performance.now() - t); }
    out.push({ type: label, insertMs, dataMiB: round(Number(size.d) / 1048576), indexMiB: round(Number(size.i) / 1048576), lookupP50: quantile(lookups, 0.5), lookupP95: quantile(lookups, 0.95), byRefP50: quantile(ranges, 0.5) });
  }
  return { rows: N, variants: out };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "measure-"));
try {
  const [version] = (await root.query("SELECT VERSION() AS v, @@innodb_buffer_pool_size AS b")) as unknown as [{ v: string; b: number }[]];
  const report: Record<string, unknown> = { at: new Date().toISOString(), node: process.version, cpu: os.cpus()[0]?.model.trim(), cores: os.cpus().length, mysql: version[0].v, bufferPoolMiB: Number(version[0].b) / 1048576 };
  if (parts.includes("explain")) report.explain = await explain(tmp);
  if (parts.includes("pool")) report.pool = await pool();
  if (parts.includes("ids")) report.ids = await ids();
  if (parts.includes("identity") || parts.includes("issues")) {
    const hot = await import("./measure-capacity-hot");
    if (parts.includes("identity")) report.identity = await hot.identity(connect, database);
    if (parts.includes("issues")) report.issues = await hot.issues(connect, database);
  }
  console.log(JSON.stringify(report, null, 1));
} finally {
  for (const db of open) await db.close().catch(() => {});
  for (const name of made) await root.query(`DROP DATABASE ${name}`);
  await root.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}
