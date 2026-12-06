/**
 * S-255 measurement: the history-heavy public reads served (a) as today's files, downloaded whole and filtered by the reader, (b) from the
 * same files held in memory and filtered by the server, (c) by the history API on SQLite and (d) by the history API on MySQL.
 * Everything runs on this machine over loopback: there is no CDN and no network distance, so only relative cost and payload size mean much.
 * Usage: MEASURE_MYSQL_URL=mysql://user:pass@127.0.0.1:3307 npx tsx scripts/measure-datasets.ts [runs]
 * It creates one database (prefix MEASURE_DB_PREFIX, default pp_measure_) and drops it at the end.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import express from "express";
import type { AddressInfo } from "node:net";
import mysql from "mysql2/promise";
import { buildHistory } from "../server/history/store";
import { createHistoryRouter } from "../server/history/api";
import { MysqlDb, parseMysqlUrl } from "../server/data";

const url = process.env.MEASURE_MYSQL_URL;
if (!url) { console.error("set MEASURE_MYSQL_URL"); process.exit(1); }
const RUNS = Number(process.argv[2]) || 100;
const FILES = ["data/generated/elections.json", "data/generated/history/prebifurcation.json", "data/reference/people/office-holders.json"];

interface Row { state: string; year: number; type: string; acNo: number; candidate: string; party: string; votes: number; position?: number }
interface Holder { state: string; role: string; person: string; start: string }
const load = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
const merged = (main: Row[], pre: Row[]) => { const ids = new Set(main.map((r) => `${r.state}-${r.year}-${r.type}`)); return [...main, ...pre.filter((r) => !ids.has(`${r.state}-${r.year}-${r.type}`))]; };

const queries = {
  seat: (rows: Row[]) => rows.filter((r) => r.state === "AP" && r.type === "assembly" && r.acNo === 7),
  party: (rows: Row[]) => {
    const by = new Map<string, { year: number; won: number; contested: number; votes: number }>();
    for (const r of rows) { if (r.party !== "TDP" || r.state !== "AP") continue; const k = `${r.year}-${r.type}`; const e = by.get(k) ?? { year: r.year, won: 0, contested: 0, votes: 0 }; e.contested++; e.votes += r.votes; if (r.position === 1) e.won++; by.set(k, e); }
    return [...by.values()].sort((a, b) => a.year - b.year);
  },
  elections: (rows: Row[]) => [...new Set(rows.map((r) => `${r.state}-${r.year}-${r.type}`))].sort(),
  holders: (h: Holder[]) => h.filter((x) => x.state === "AP" && x.start <= "2026-06-01"),
};
const apiPath: Record<keyof typeof queries, string> = {
  seat: "/history/constituency/AP/7", party: "/history/party/TDP/seats-over-time?state=AP", elections: "/history/elections", holders: "/history/office-holders?asOf=2026-06-01&state=AP",
};

async function time(fn: () => Promise<number>): Promise<{ p50: number; p95: number; bytes: number }> {
  for (let i = 0; i < 5; i++) await fn();
  const ms: number[] = []; let bytes = 0;
  for (let i = 0; i < RUNS; i++) { const t = performance.now(); bytes = await fn(); ms.push(performance.now() - t); }
  ms.sort((a, b) => a - b);
  const at = (q: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] * 100) / 100;
  return { p50: at(0.5), p95: at(0.95), bytes };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "measure-"));
const name = (process.env.MEASURE_DB_PREFIX || "pp_measure_") + crypto.randomBytes(4).toString("hex");
const u = parseMysqlUrl(url);
const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4`);
const my = new MysqlDb({ ...parseMysqlUrl(url, name), poolSize: 4 });
const servers: { close: () => void }[] = [];
const listen = async (app: express.Express) => { const s = app.listen(0, "127.0.0.1"); servers.push(s); await new Promise((r) => s.once("listening", r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
try {
  const file = path.join(tmp, "history.db");
  const t0 = performance.now(); await buildHistory({ dbPath: file }); const t1 = performance.now();
  const built = await buildHistory({ db: my }); const t2 = performance.now();

  const fileApp = express(); for (const f of FILES) fileApp.get("/" + f, (_q, res) => { res.sendFile(path.resolve(f)); });
  const rows = merged(load(FILES[0]).results, load(FILES[1]).results), holders: Holder[] = load(FILES[2]).records;
  const memApp = express(); for (const k of Object.keys(queries) as (keyof typeof queries)[]) memApp.get("/" + k, (_q, res) => { res.json(k === "holders" ? queries.holders(holders) : queries[k](rows)); });
  const liteApp = express(); liteApp.use(createHistoryRouter({ dbPath: file }));
  const myApp = express(); myApp.use(createHistoryRouter({ db: my }));
  const [files, mem, lite, remote] = [await listen(fileApp), await listen(memApp), await listen(liteApp), await listen(myApp)];

  const text = async (p: string) => { const r = await fetch(p); if (!r.ok) throw new Error(`${r.status} ${p}`); return r.text(); };
  const out: Record<string, unknown>[] = [];
  for (const k of Object.keys(queries) as (keyof typeof queries)[]) {
    const need = k === "holders" ? [FILES[2]] : [FILES[0], FILES[1]];
    const gz = need.reduce((n, f) => n + zlib.gzipSync(fs.readFileSync(f)).length, 0);
    const download = await time(async () => {
      const parts = await Promise.all(need.map((f) => text(`${files}/${f}`)));
      const parsed = parts.map((p) => JSON.parse(p));
      if (k === "holders") queries.holders(parsed[0].records); else queries[k](merged(parsed[0].results, parsed[1].results));
      return parts.reduce((n, p) => n + Buffer.byteLength(p), 0);
    });
    const server = async (p: string) => { let body = ""; const r = await time(async () => { body = await text(p); return Buffer.byteLength(body); }); return { ...r, gzip: zlib.gzipSync(body).length }; };
    out.push({ read: k, wholeFiles: { ...download, gzip: gz }, memory: await server(`${mem}/${k}`), sqlite: await server(lite + apiPath[k]), mysql: await server(remote + apiPath[k]) });
  }
  const cpu = os.cpus()[0]?.model.trim();
  console.log(JSON.stringify({ at: new Date().toISOString(), node: process.version, platform: `${os.platform()} ${os.release()}`, cpu, cores: os.cpus().length, runs: RUNS, rows: built.counts.results, buildMs: { sqlite: Math.round(t1 - t0), mysql: Math.round(t2 - t1) }, reads: out }, null, 1));
} finally {
  for (const s of servers) s.close();
  await my.close(); await root.query(`DROP DATABASE ${name}`); await root.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}
