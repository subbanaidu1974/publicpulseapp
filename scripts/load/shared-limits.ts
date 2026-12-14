/**
 * Do the limits hold across several app servers (S-264)? Localhost only.
 *
 *   npx tsx scripts/load/shared-limits.ts                        3 servers started from dist/ (or from source), one shared store
 *   npx tsx scripts/load/shared-limits.ts --instances 2 --seconds 20
 *   npx tsx scripts/load/shared-limits.ts --control              the same servers WITHOUT the shared store: must FAIL (shows the test can)
 *   npx tsx scripts/load/shared-limits.ts --url http://127.0.0.1:18080    a running cluster behind one proxy (the deploy rehearsal); adds the
 *                                                                sign-up code limits, which live in the identity store the servers share
 *
 * The shared store of the started servers is a MySQL database when SHARED_LIMITS_MYSQL_URL or MYSQL_TEST_URL is set (created and dropped here),
 * else a SQLite file. Every request comes from one address, as one abusive client's would, and goes to the servers in turn.
 *
 *   edge     the public API limiter (RATE_LIMIT_BURST 120, RATE_LIMIT_PER_SEC 20): in T seconds at most 120 + 20 T requests are served
 *   export   the issue export limit (CIVIC_EXPORT_PER_HOUR 20)
 *   sms      (--url only) sign-up codes: 3 per phone and 10 per address in 10 minutes
 *
 * The survey respond limiter is not here: it stays in memory on each server (owner decision).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { assertLocal, isMain, randPhone, startServer, type Started } from "./harness";

export const EDGE = { burst: 120, perSecond: 20 }, EXPORT_PER_HOUR = 20;

export interface Check { name: string; limit: number; admitted: number; refused: number; other: number; sent: number; seconds: number; ok: boolean }

interface Tally { sent: number; admitted: number; refused: number; other: number; seconds: number }

/** `total` requests, or as many as fit in `seconds`, spread over the targets in turn with `parallel` in flight. */
export async function flood(targets: string[], o: { path: string; total?: number; seconds?: number; parallel?: number; init?: (n: number) => RequestInit }): Promise<Tally> {
  const t: Tally = { sent: 0, admitted: 0, refused: 0, other: 0, seconds: 0 };
  const start = Date.now(), end = o.seconds ? start + o.seconds * 1000 : Infinity, total = o.total ?? Infinity;
  const worker = async () => {
    while (t.sent < total && Date.now() < end) {
      const n = t.sent++;
      try {
        const r = await fetch(targets[n % targets.length] + o.path, o.init?.(n));
        await r.arrayBuffer();
        if (r.status === 429) t.refused++; else if (r.ok) t.admitted++; else t.other++;
      } catch { t.other++; }
    }
  };
  await Promise.all(Array.from({ length: o.parallel ?? 24 }, worker));
  t.seconds = (Date.now() - start) / 1000;
  return t;
}

/** The export limit: a fixed number, whatever the number of servers. */
export async function checkExport(targets: string[]): Promise<Check> {
  const t = await flood(targets, { path: "/api/v1/civic/issues/export?format=csv", total: EXPORT_PER_HOUR * 4, parallel: 6 });
  return { name: "issue export per hour", limit: EXPORT_PER_HOUR, ...t, ok: t.other === 0 && t.admitted > 0 && t.admitted <= EXPORT_PER_HOUR };
}

/** The edge limiter: burst + refill x time. At least 8 in 10 of that must also get through, or the limit is not the one configured. */
export async function checkEdge(targets: string[], seconds: number): Promise<Check> {
  const t = await flood(targets, { path: "/api/v1/states", seconds });
  const limit = Math.floor(EDGE.burst + EDGE.perSecond * t.seconds);
  // nothing refused means this machine never got past the limit, so nothing was shown: that fails too
  return { name: `public API, ${EDGE.burst} burst + ${EDGE.perSecond}/s`, limit, ...t, ok: t.other === 0 && t.refused > 0 && t.admitted <= limit && t.admitted >= 0.8 * limit };
}

/** The export requests also used the edge bucket: let it fill up again (120 tokens at 20 a second) before counting. */
const refill = () => new Promise((r) => setTimeout(r, (EDGE.burst / EDGE.perSecond + 1) * 1000));

const signup = (phone: () => string) => (): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: phone() }) });

export async function checkSms(targets: string[]): Promise<Check[]> {
  const victim = randPhone(), path_ = "/api/v1/civic/identity/signup/request";
  const one = await flood(targets, { path: path_, total: 12, parallel: 3, init: signup(() => victim) });
  const many = await flood(targets, { path: path_, total: 30, parallel: 3, init: signup(randPhone) });
  const perIp = one.admitted + many.admitted;
  return [
    { name: "sign-up codes for one phone, 10 min", limit: 3, ...one, ok: one.other === 0 && one.admitted > 0 && one.admitted <= 3 },
    { name: "sign-up codes for one address, 10 min", limit: 10, sent: one.sent + many.sent, admitted: perIp, refused: one.refused + many.refused, other: many.other, seconds: one.seconds + many.seconds, ok: many.other === 0 && perIp > 0 && perIp <= 10 },
  ];
}

export const report = (checks: Check[]) => checks.map((c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name}: served ${c.admitted} of ${c.sent} (limit ${c.limit}), refused ${c.refused}, other ${c.other}, ${c.seconds.toFixed(1)} s`).join("\n");

/** Requests each server judged by itself because the shared store did not answer in time (its /metrics). */
async function fallbacks(base: string): Promise<number> {
  const text = await (await fetch(base + "/metrics")).text();
  return Number(/^pulse_shared_rate_fallbacks_total (\d+)/m.exec(text)?.[1] ?? NaN);
}

export async function runLocal(o: { instances: number; seconds: number; control?: boolean }): Promise<{ checks: Check[]; engine: string; fallbacks: number[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-shared-"));
  const mysqlUrl = process.env.SHARED_LIMITS_MYSQL_URL || process.env.MYSQL_TEST_URL;
  const servers: Started[] = [];
  let drop: () => Promise<void> = async () => undefined;
  try {
    const env: Record<string, string> = { NODE_ENV: "staging", CIVIC_ALLOW_DEMO: "1", CIVIC_JOBS: "0", CIVIC_SHARED_DB: "", CIVIC_SHARED_DB_URL: "", RATE_LIMIT_BURST: String(EDGE.burst), RATE_LIMIT_PER_SEC: String(EDGE.perSecond), CIVIC_EXPORT_PER_HOUR: String(EXPORT_PER_HOUR) };
    let engine = "none (control)";
    if (!o.control && mysqlUrl) {
      const url = new URL(mysqlUrl), name = "pp_load_" + crypto.randomBytes(5).toString("hex");
      const root = await mysql.createConnection({ uri: mysqlUrl });
      await root.query(`CREATE DATABASE ${name}`);
      drop = async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); };
      url.pathname = "/" + name;
      env.CIVIC_SHARED_DB_URL = url.toString();
      engine = "MySQL";
    } else if (!o.control) { env.CIVIC_SHARED_DB = path.join(dir, "shared.db"); engine = "SQLite file"; }
    for (let i = 0; i < o.instances; i++) servers.push(await startServer(env)); // one after another: the first creates the shared tables
    const targets = servers.map((s) => s.base);
    const checks = [await checkExport(targets)];
    await refill();
    checks.push(await checkEdge(targets, o.seconds));
    return { checks, engine, fallbacks: await Promise.all(targets.map(fallbacks)) };
  } finally {
    for (const s of servers) await s.stop();
    await drop().catch((e) => console.error("could not drop the load database:", (e as Error).message));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
  const seconds = Number(arg("--seconds") ?? 10), url = arg("--url");
  let checks: Check[];
  if (url) {
    assertLocal(url);
    checks = [await checkExport([url])];
    await refill();
    checks.push(await checkEdge([url], seconds));
    await refill(); // the flood emptied the bucket: fill it before the sign-up codes
    checks.push(...await checkSms([url]));
    console.log(`cluster behind ${url}`);
  } else {
    const r = await runLocal({ instances: Number(arg("--instances") ?? 3), seconds, control: process.argv.includes("--control") });
    checks = r.checks;
    console.log(`servers: ${r.fallbacks.length}, shared store: ${r.engine}, shared-store fallbacks per server: ${r.fallbacks.join(", ")}`);
  }
  console.log(report(checks));
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}
