/**
 * The "identity" and "issues" parts of scripts/measure-capacity.ts (S-274): the statements the hot request paths really send (captured from the
 * repositories, not copied here), their MySQL plans and timings, and the throughput of those paths at several pool sizes. Invented rows only.
 */
import crypto from "node:crypto";
import { migrate } from "../server/data";
import type { Db, MysqlDb, Param } from "../server/data";
import { identityMysqlMigrations } from "../server/data/schema/identity";
import { issuesMysqlMigrations } from "../server/data/schema/issues";
import { CoreStore } from "../server/data/repos/core";
import { RateStore } from "../server/data/repos/rate";
import { OtpStore } from "../server/data/repos/otp";
import { PinFailureStore } from "../server/data/repos/pinFailures";
import { HouseholdStore } from "../server/data/repos/households";
import { EnrolmentStore } from "../server/data/repos/enrolment";
import { IssueCore } from "../server/data/repos/issueCore";
import { IssueReads, publicListSql } from "../server/data/repos/issueReads";

export type Connect = (name: string, poolSize?: number) => MysqlDb;
export type Database = () => Promise<string>;

const round = (n: number) => Math.round(n * 100) / 100;
const quantile = (ms: number[], q: number) => round([...ms].sort((a, b) => a - b)[Math.min(ms.length - 1, Math.floor(q * ms.length))]);
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const iso = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

async function fill(db: Db, table: string, cols: string[], n: number, row: (i: number) => Param[]) {
  const one = "(" + cols.map(() => "?").join(",") + ")";
  for (let from = 0; from < n; from += 2000) {
    const rows = Array.from({ length: Math.min(2000, n - from) }, (_x, k) => row(from + k));
    await db.run(`INSERT INTO ${table} (${cols.map((c) => "`" + c + "`").join(",")}) VALUES ${rows.map(() => one).join(",")}`, rows.flat());
  }
}

/** A handle that remembers the last parameters of every statement it sends, transactions included. */
function recording(db: Db, seen: Map<string, Param[]>): Db {
  return {
    engine: db.engine,
    get: <T>(sql: string, p?: Param[]) => { seen.set(sql, p ?? []); return db.get<T>(sql, p); },
    all: <T>(sql: string, p?: Param[]) => { seen.set(sql, p ?? []); return db.all<T>(sql, p); },
    run: (sql, p) => { seen.set(sql, p ?? []); return db.run(sql, p); },
    exec: (sql) => db.exec(sql),
    upsert: (t, r, k, u) => db.upsert(t, r, k, u),
    forUpdate: (sql) => db.forUpdate(sql),
    tx: (fn, o) => db.tx((t) => fn(recording(t, seen)), o),
    close: () => db.close(),
  };
}

/** Median of the path, and the plan of each statement it sent. */
async function paths(db: MysqlDb, list: [string, (d: Db) => Promise<unknown>][]) {
  const out: Record<string, unknown> = {};
  for (const [label, run] of list) {
    const seen = new Map<string, Param[]>(), rec = recording(db, seen);
    const ms: number[] = [];
    for (let i = 0; i < 20; i++) { const t = performance.now(); await run(rec); ms.push(performance.now() - t); if (ms.reduce((a, b) => a + b, 0) > 5000) break; }
    const plan: string[] = [];
    for (const [sql, params] of seen) {
      if (!/^\s*(SELECT|UPDATE|DELETE)/i.test(sql)) continue;
      const rows = await db.all<Record<string, unknown>>("EXPLAIN FORMAT=TRADITIONAL " + sql, params);
      for (const r of rows) plan.push(`${r.table}: ${r.type} key=${r.key ?? "-"} rows=${r.rows}${r.Extra ? ` (${r.Extra})` : ""}`);
    }
    out[label] = { p50: quantile(ms, 0.5), max: quantile(ms, 1), runs: ms.length, plan };
  }
  return out;
}

/** Operations a second and p95 of `op` with 64 callers, per pool size. */
async function pools(connect: Connect, name: string, ops: [string, number, (d: Db, i: number) => Promise<unknown>][]) {
  const out: Record<string, unknown>[] = [];
  for (const size of [1, 2, 4, 8, 16, 32]) {
    const db = connect(name, size);
    const row: Record<string, unknown> = { poolSize: size };
    for (const [label, total, op] of ops) {
      const ms: number[] = []; let next = 0; const t0 = performance.now();
      await Promise.all(Array.from({ length: 64 }, async () => { while (next < total) { const i = next++; const t = performance.now(); await op(db, i); ms.push(performance.now() - t); } }));
      row[label] = { perSec: Math.round(total / ((performance.now() - t0) / 1000)), p95: quantile(ms, 0.95) };
    }
    out.push(row);
    await db.close(); // pools left open add up to the server's connection limit
  }
  return out;
}

export async function identity(connect: Connect, database: Database) {
  const name = await database();
  const db = connect(name);
  await migrate(db, identityMysqlMigrations());
  const P = 200_000, H = 50_000;
  const person = (i: number) => "p" + (i % P), token = (i: number) => sha("t" + i), phone = (i: number) => sha("ph" + (i % P));
  await fill(db, "persons", ["id", "tier", "phone_hash", "created_at", "eligible_from"], P, (i) => [person(i), "T1", phone(i), iso(i), iso(i)]);
  await fill(db, "sessions", ["token_hash", "person_id", "created_at", "expires_at", "id", "last_seen_at"], 2 * P, (i) => [token(i), person(i), iso(i), "2030-01-01T00:00:00.000Z", "s" + i, iso(i)]);
  await fill(db, "roles", ["person_id", "role", "granted_by", "granted_at"], 5000, (i) => [person(i * 37), i % 50 ? "volunteer" : "admin", "seed", iso(i)]);
  await fill(db, "rate_events", ["key", "ts"], 200_000, (i) => [sha("k" + (i % 20_000)), 1_000_000 + i]);
  await fill(db, "otps", ["phone_hash", "purpose", "code_hash", "expires_at"], 5000, (i) => [phone(i), "signup", "c", iso(i)]);
  await fill(db, "pin_failures", ["person_id", "source_key", "failed", "updated_at"], 20_000, (i) => [person(i), sha("src" + (i % 100)), 0, iso(i)]);
  await fill(db, "hh_household", ["id", "head_person_id", "created_at"], H, (i) => ["h" + i, person(i * 2), i]);
  await fill(db, "hh_member", ["id", "household_id", "person_id", "relation", "status", "created_at"], H * 2, (i) => ["m" + i, "h" + (i % H), person(i * 2 + 1), "spouse", "accepted", i]);
  await fill(db, "hh_invite", ["id", "household_id", "phone_hash", "relation", "status", "created_at", "expires_at"], 20_000, (i) => ["i" + i, "h" + (i % H), sha("inv" + i), "spouse", i % 4 ? "accepted" : "pending", i, i + 1000]);
  await fill(db, "enrolments", ["id", "volunteer_id", "context_kind", "person_id", "code_hash", "status", "created_at", "expires_at"], 50_000,
    (i) => ["e" + i, person(i % 500), "visit", person(i), sha("code" + i), i % 100 ? "activated" : "pending", iso(i), "2030-01-01T00:00:00.000Z"]);
  await db.all("ANALYZE TABLE persons, sessions, roles, rate_events, otps, pin_failures, hh_household, hh_member, hh_invite, enrolments");

  const core = (d: Db) => new CoreStore(d);
  const signedIn = async (d: Db, i: number) => { const r = await core(d).authRow(token((i * 7919) % (2 * P))); await core(d).roleNames(r!.id); };
  const result = await paths(db, [
    ["signed-in request (session, then roles)", (d) => signedIn(d, 11)],
    ["session touch", (d) => core(d).touch(token(11), iso(5), iso(9))],
    ["role check", (d) => core(d).holds(person(37), "volunteer")],
    ["session list of a person", (d) => core(d).list(person(11), iso(0))],
    ["sign-in by phone", (d) => core(d).onPhoneHashes([phone(11)])],
    ["rate limit check", (d) => new RateStore(d).allow(sha("k7"), 1_000_000, 3_600_000, 1_300_000)],
    ["one-time code read", (d) => new OtpStore(d).row([phone(11)], "signup")],
    ["PIN lock check", (d) => new PinFailureStore(d).lockedAnywhere(person(11), iso(0))],
    ["household of a head", (d) => new HouseholdStore(d).byHead(person(20))],
    ["household members", (d) => new HouseholdStore(d).members("h10")],
    ["household pending invites", (d) => new HouseholdStore(d).pendingInvites("h10")],
    ["enrolment by code", (d) => new EnrolmentStore(d).pendingByCode(sha("code100"), iso(0))],
  ]);
  const pool = await pools(connect, name, [
    ["signedInRequest", 6000, signedIn],
    ["rateLimit", 3000, (d, i) => new RateStore(d).allow(sha("pool" + i), 100, 3_600_000, Date.now())],
  ]);
  return { rows: { persons: P, sessions: 2 * P, households: H, members: 2 * H, enrolments: 50_000 }, paths: result, pool };
}

export async function issues(connect: Connect, database: Database) {
  const name = await database();
  const db = connect(name);
  await migrate(db, issuesMysqlMigrations());
  const N = 200_000, V = 4000;
  const id = (i: number) => sha("i" + i).slice(0, 32), village = (i: number) => "V-" + ((i * 7) % V);
  const cats = ["roads", "water", "power", "sanitation", "health"];
  await fill(db, "issue", ["id", "category", "desc_en", "village_lgd", "department", "status", "moderation", "reporter_id", "created_at", "updated_at"], N,
    (i) => [id(i), cats[i % cats.length], "invented report " + i, village(i), "Dept " + (i % 12), i % 3 ? "Reported" : "Resolved", i % 100 ? "ok" : "held", "u" + (i % 50_000), iso(i), iso(i)]);
  await fill(db, "issue_event", ["issue_id", "type", "status", "village_lgd", "at"], N * 3, (i) => [id(Math.floor(i / 3)), "status", "Reported", village(Math.floor(i / 3)), iso(i)]);
  await fill(db, "issue_me_too", ["issue_id", "person_id", "at"], N * 2, (i) => [id(Math.floor(i / 2)), "u" + i, iso(i)]);
  await fill(db, "officer_rebuttal", ["id", "issue_id", "officer_tag", "text", "at"], N / 2, (i) => ["r" + i, id(i * 2), "officer-" + (i % 300), "invented answer", iso(i)]);
  await db.all("ANALYZE TABLE issue, issue_event, issue_me_too, officer_rebuttal");

  const core = (d: Db) => new IssueCore(d), reads = (d: Db) => new IssueReads(d);
  const mid = (i: number) => id((i * 7919) % N);
  const shortList = publicListSql([], [], null, 51); // a page of 50 and one to tell whether more follow
  const detail = async (d: Db, i: number) => { await core(d).get(mid(i)); await reads(d).timeline(mid(i)); await core(d).support(mid(i)); await reads(d).rebuttalsOf(mid(i)); };
  const result = await paths(db, [
    ["issue page (row, timeline, support, rebuttals)", (d) => detail(d, 1)],
    ["has this person supported it", (d) => core(d).hasMeToo(mid(1), "u5")],
    ["merge candidates of a new report", (d) => core(d).openCandidates(village(11), "water")],
    ["public list, newest page", (d) => reads(d).publicList([], [], null)],
    ["public list, only the 51 rows a page shows", (d) => d.all(shortList.sql, shortList.params)],
    ["public feed, from the start", (d) => reads(d).feed(0, 500)],
    ["support counts of 500 issues", (d) => reads(d).supportOf(Array.from({ length: 500 }, (_x, i) => id(i)))],
    ["all visible issues (department and state metrics)", (d) => reads(d).visible()],
    ["moderation metrics, all time", (d) => reads(d).moderationCounts("")],
  ]);
  let added = 0;
  const pool = await pools(connect, name, [
    ["issuePage", 3000, detail],
    ["publicList", 600, (d) => reads(d).publicList([], [], null)],
    ["publicList51", 3000, (d) => d.all(shortList.sql, shortList.params)],
    ["support", 3000, (d, i) => d.tx(async (t) => { await core(t).addMeToo(mid(i), "pool-" + added++, iso(i), 0); await core(t).addEvent(mid(i), "me_too", null, iso(i)); })],
  ]);
  return { rows: { issues: N, events: N * 3, support: N * 2, rebuttals: N / 2 }, paths: result, pool };
}
