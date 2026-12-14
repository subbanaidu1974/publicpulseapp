/**
 * Rehearsal of the read-only database switch (S-268) against a REAL MySQL replica, both servers on this machine: replication lag, the lag check
 * (D8: a replica more than 5 s behind, or stopped, is not read), how long a takedown stays in the public list, and what a request gets when the
 * replica is down, frozen or has stopped replicating. The server that answers a read is asked for @@server_id (1 primary, 2 replica).
 *
 *   npx tsx scripts/read-perf-replica.ts [rows]          default 20000 invented issues
 *
 * It starts two containers of its own from the LOCAL image mysql:8.4 (--pull never): pp-replica-primary on 127.0.0.1:3341 and pp-replica-replica on
 * 127.0.0.1:3342 (change with REPLICA_PREFIX and REPLICA_PORT), on a network of their own, and removes all three at the end. It refuses to run
 * if a container of that name exists. The public list it reads is the application's own `listIssues` with CIVIC_ISSUES_READ_DB_URL set.
 * Nothing here says anything about a network between machines: the lag measured is the floor, not what a real replica will show.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Param } from "../server/data/types";

process.env.CIVIC_DB = ":memory:";
const { MysqlDb, migrate, parseMysqlUrl } = await import("../server/data");
const { issuesMysqlMigrations } = await import("../server/data/schema/issues");
const { useStoreDb, clearSwitchedStores } = await import("../server/civic/core/switchedStores");
const { listIssues, publicIssue } = await import("../server/civic/issues/public");
const { closeReadOnlyForTests, publicReadDb } = await import("../server/data/readonly");
const { IssueReads } = await import("../server/data/repos/issueReads");
type MyDb = InstanceType<typeof MysqlDb>;

const rows = Math.max(1000, Number(process.argv[2]) || 20_000);
const prefix = process.env.REPLICA_PREFIX || "pp-replica";
const port = Number(process.env.REPLICA_PORT) || 3341;
const names = { net: `${prefix}-net`, primary: `${prefix}-primary`, replica: `${prefix}-replica` };
const password = crypto.randomBytes(12).toString("hex");
const DB = "pp_replica_rehearsal";
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const url = (p: number, user = "root", db = "mysql") => `mysql://${user}:${password}@127.0.0.1:${p}/${db}`;
const round = (n: number) => Math.round(n * 10) / 10;
const stats = (ms: number[]) => { const s = [...ms].sort((a, b) => a - b); const at = (q: number) => round(s[Math.min(s.length - 1, Math.floor(q * s.length))]); return { n: s.length, p50: at(0.5), p95: at(0.95), max: at(1) }; };
const iso = (ms = Date.now()) => new Date(ms).toISOString();

const step = (s: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`); // progress, on stderr

async function until(what: string, ready: () => Promise<boolean>, timeoutMs = 60_000, everyMs = 1): Promise<number> {
  const t = performance.now();
  for (;;) {
    if (await ready()) return performance.now() - t;
    if (performance.now() - t > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

function start(name: string, hostPort: number, serverId: number): void {
  docker("run", "-d", "--pull", "never", "--name", name, "--network", names.net, "-p", `127.0.0.1:${hostPort}:3306`, "-e", `MYSQL_ROOT_PASSWORD=${password}`, "mysql:8.4",
    `--server-id=${serverId}`, "--gtid-mode=ON", "--enforce-gtid-consistency=ON");
}
async function answers(p: number): Promise<void> {
  await until(`MySQL on port ${p}`, async () => {
    const db = new MysqlDb({ ...parseMysqlUrl(url(p)), poolSize: 1 });
    try { await db.get("SELECT 1 AS x"); return true; } catch { return false; } finally { await db.close(); }
  }, 180_000, 1000);
}

const COLS = ["id", "category", "desc_en", "village_lgd", "department", "status", "moderation", "reporter_id", "created_at", "updated_at", "channel"];
const issueRow = (id: string, at: string, n = 0): Param[] => [id, "water", "invented report", "V-" + (n % 400), "Dept", "Reported", "ok", "pseud-" + n, at, at, "app"];
const insertIssues = (db: MyDb, list: Param[][]) => db.run(`INSERT INTO issue (${COLS.join(",")}) VALUES ${list.map(() => `(${COLS.map(() => "?").join(",")})`).join(",")}`, list.flat());

async function main(): Promise<void> {
  const taken = docker("ps", "-a", "--format", "{{.Names}}").split(/\s+/).filter((n) => n === names.primary || n === names.replica);
  if (taken.length) throw new Error(`container ${taken.join(", ")} already exists: remove it or set REPLICA_PREFIX`);
  const open: MyDb[] = [];
  const connect = (p: number, db = DB, poolSize = 4) => { const d = new MysqlDb({ ...parseMysqlUrl(url(p, "root", db)), poolSize }); open.push(d); return d; };
  const report: Record<string, unknown> = { at: iso(), rows };
  docker("network", "create", names.net);
  try {
    start(names.primary, port, 1); start(names.replica, port + 1, 2);
    await answers(port); await answers(port + 1);
    const p0 = connect(port, "mysql", 1), r0 = connect(port + 1, "mysql", 1);
    // forget what the image's first start wrote, so that the replica takes only what happens from here
    await p0.exec("RESET BINARY LOGS AND GTIDS"); await r0.exec("RESET BINARY LOGS AND GTIDS");
    await p0.exec(`CREATE USER 'repl'@'%' IDENTIFIED BY '${password}'`);
    await p0.exec("GRANT REPLICATION SLAVE ON *.* TO 'repl'@'%'");
    await r0.exec(`CHANGE REPLICATION SOURCE TO SOURCE_HOST='${names.primary}', SOURCE_USER='repl', SOURCE_PASSWORD='${password}', SOURCE_AUTO_POSITION=1, GET_SOURCE_PUBLIC_KEY=1`);
    await r0.exec("START REPLICA");
    await r0.exec("SET GLOBAL super_read_only = ON");
    await p0.exec(`CREATE DATABASE ${DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await p0.exec(`CREATE USER 'reader'@'%' IDENTIFIED BY '${password}'`);
    await p0.exec(`GRANT SELECT ON ${DB}.* TO 'reader'@'%'`);

    const primary = connect(port, DB, 24);
    await migrate(primary, issuesMysqlMigrations());
    const t0 = Date.now() - rows * 60_000 - 3_600_000;
    for (let from = 0; from < rows; from += 1000) await insertIssues(primary, Array.from({ length: Math.min(1000, rows - from) }, (_x, k) => issueRow("seed-" + (from + k), iso(t0 + (from + k) * 60_000), from + k)));
    const replica = connect(port + 1);
    const onReplica = async (id: string) => !!(await replica.get("SELECT 1 AS x FROM issue WHERE id = ?", [id]).catch(() => undefined));
    report.seedCatchUpMs = round(await until("the seed rows", () => onReplica("seed-" + (rows - 1))));
    report.mysql = (await primary.get<{ v: string }>("SELECT VERSION() AS v"))!.v;

    useStoreDb("issues", primary);
    process.env.CIVIC_ISSUES_READ_DB_URL = url(port + 1, "reader", DB);
    let next = 0;
    const fresh = async (): Promise<string> => { const id = "new-" + next++; await insertIssues(primary, [issueRow(id, iso(), next)]); return id; };
    // the statement the public list sends, on the handle the list uses (listIssues itself also resolves each row's place, which would blur the times)
    const listed = async (id: string) => (await new IssueReads(publicReadDb("issues", primary)).publicList([], [], null)).some((r) => r.id === id);
    const inApiList = async (id: string) => (await listIssues({ limit: 100 })).items.some((i) => i.id === id);

    /* ---- what the lag check lets a public read see ---- */
    await primary.exec("CREATE TABLE marker (n INT PRIMARY KEY)");
    const committed: number[] = []; // committed[n - 1]: when marker n committed on the primary
    const marker = async () => { const n = committed.length + 1; await primary.run("INSERT INTO marker (n) VALUES (?)", [n]); committed.push(performance.now()); };
    /** One read through the public handle: which server answered, and how old the oldest commit it does not show is. */
    const probe = async () => {
      const asked = performance.now(), upTo = committed.length;
      const x = (await publicReadDb("issues", primary).get<{ s: number; n: number }>("SELECT @@server_id AS s, COALESCE(MAX(n), 0) AS n FROM marker"))!;
      const n = Number(x.n);
      return { replica: Number(x.s) === 2, ms: performance.now() - asked, staleMs: n < upTo ? Math.max(0, asked - committed[n]) : 0 };
    };
    const onReplicaNow = async () => (await probe()).replica;
    /** A marker and a read every 100 ms for `ms`. */
    const watch = async (ms: number) => {
      const end = performance.now() + ms;
      let reads = 0, fromReplica = 0, worst = 0;
      do {
        await marker();
        const p = await probe();
        reads++;
        if (p.replica) { fromReplica++; worst = Math.max(worst, p.staleMs); }
        await sleep(100);
      } while (performance.now() < end);
      return { reads, fromReplica, oldestMissingFromAReplicaReadMs: round(worst) };
    };
    const onReplicaRow = async (id: string) => (await replica.get<{ m: string }>("SELECT moderation AS m FROM issue WHERE id = ?", [id]))?.m;

    /* ---- lag: commit on the primary to visible on the replica ---- */
    const applier = async () => { const x = (await r0.get<Record<string, unknown>>("SHOW REPLICA STATUS"))!; return `io=${x.Replica_IO_Running} sql=${x.Replica_SQL_Running} behind=${x.Seconds_Behind_Source}s state="${x.Replica_SQL_Running_State}" error="${x.Last_Error}"`; };
    const catchUp = async () => { const id = await fresh(); await until("the replica to catch up", () => onReplica(id), 900_000, 200); };
    const lag = async (n: number) => { const ms: number[] = []; for (let i = 0; i < n; i++) { const id = await fresh(); ms.push(await until(id, () => onReplica(id)).catch(async (e: Error) => { step(await applier()); throw e; })); } return stats(ms); };
    /** How long after the takedown commits the public list (read from the replica) no longer shows the issue. */
    const takedown = async (n: number) => {
      const ms: number[] = [];
      for (let i = 0; i < n; i++) {
        const id = "td-" + next++;
        // dated ahead of the load's rows, so it stays on the first page of the list until it is taken down
        await insertIssues(primary, [issueRow(id, iso(Date.now() + 3_600_000), next)]);
        await until(id + " listed", () => listed(id));
        await primary.run("UPDATE issue SET moderation = 'taken_down' WHERE id = ?", [id]);
        ms.push(await until(id + " gone", async () => !(await listed(id))));
      }
      return stats(ms);
    };
    /** 16 writers of one-row transactions on the primary, together at most `rate` a second (0: as fast as they can). */
    const writers = (rate: number) => {
      let stop = false, written = 0; const began = performance.now();
      const all = Array.from({ length: 16 }, async (_x, w) => {
        for (let k = 0; !stop; k++) {
          if (rate) { const wait = began + (k * 16 + w) * (1000 / rate) - performance.now(); if (wait > 0) await sleep(wait); }
          await insertIssues(primary, [issueRow(`load-${w}-${next++}`, iso(), next)]); written++;
        }
      });
      return async () => { stop = true; await Promise.all(all); return { written, perSec: Math.round(written / ((performance.now() - began) / 1000)) }; };
    };
    step("idle");
    await until("the lag check to let the replica be read", onReplicaNow, 60_000, 100);
    report.idle = { lagMs: await lag(200), takedownGoneMs: await takedown(50), lagCheck: await watch(10_000) };
    // steady write load: after LOAD_SECONDS of it, how long one takedown needs to leave the list (the backlog the replica has by then)
    const seconds = Number(process.env.LOAD_SECONDS) || 30;
    const loads: object[] = [];
    for (const rate of [50, 100, 250, 500, 0]) {
      step("load " + (rate || "unpaced"));
      const victim = "td-" + next++;
      await insertIssues(primary, [issueRow(victim, iso(Date.now() + 3_600_000), next)]);
      await until("the victim listed", () => listed(victim), 900_000);
      const stop = writers(rate);
      let writesPerSec = 0, goneMs = 0, rawMs = 0, behind: unknown = null, lagCheck: object = {};
      try {
        lagCheck = await watch(seconds * 1000);
        behind = (await r0.get<Record<string, unknown>>("SHOW REPLICA STATUS"))!.Seconds_Behind_Source;
        await primary.run("UPDATE issue SET moderation = 'taken_down' WHERE id = ?", [victim]);
        const gone = until("the victim gone", async () => !(await listed(victim)), 900_000, 20);
        const raw = until("the takedown on the replica", async () => (await onReplicaRow(victim)) === "taken_down", 900_000, 20);
        await sleep(5000);
        writesPerSec = (await stop()).perSec;
        [goneMs, rawMs] = await Promise.all([gone, raw]);
      } finally { await stop(); }
      loads.push({ offered: rate || "unpaced", writesPerSec, lagCheck, secondsBehindSourceAtTakedown: behind, takedownOnReplicaMs: round(rawMs), takedownGoneFromListMs: round(goneMs) });
      step(await applier());
      await catchUp();
    }
    report.load = { writers: 16, afterSecondsOfLoad: seconds, runs: loads };
    step("large update");
    // one large transaction: the replica applies it only after the primary has committed it
    const bulkStart = performance.now();
    await primary.run("UPDATE issue SET updated_at = ? WHERE id LIKE 'seed-%'", [iso()]);
    const bulkMs = performance.now() - bulkStart;
    const after = await fresh();
    report.oneLargeUpdate = { rows, primaryMs: round(bulkMs), replicaBehindMs: round(await until("the row after the update", () => onReplica(after), 900_000)) };

    /* ---- replication stopped while the replica still answers ---- */
    step("replication stopped");
    const r = connect(port + 1, "mysql", 1);
    const stoppedThreads: object[] = [];
    for (const thread of ["SQL_THREAD", "IO_THREAD"]) {
      const hidden = "stale-" + next++;
      await insertIssues(primary, [issueRow(hidden, iso(Date.now() + 7_200_000), next)]);
      await until("the replica to be read", onReplicaNow, 120_000, 100);
      await until("the issue", () => listed(hidden));
      await r.exec("STOP REPLICA " + thread);
      await primary.run("UPDATE issue SET moderation = 'taken_down' WHERE id = ?", [hidden]);
      const began = performance.now();
      let goneMs: number | null = null;
      const gone = until("the takedown to show", async () => !(await listed(hidden)), 60_000, 100).then((ms) => { goneMs = ms; });
      const lagCheck = await watch(12_000);
      await gone;
      const status = (await r.get<Record<string, unknown>>("SHOW REPLICA STATUS"))!;
      const detail = await publicIssue(hidden).then(() => "served", (e: Error) => e.message);
      const stale = { stopped: thread, takedownGoneFromListMs: round(goneMs!), watchedMs: round(performance.now() - began), lagCheck, detailPage: detail, secondsBehindSource: status.Seconds_Behind_Source ?? null };
      await r.exec("START REPLICA " + thread);
      stoppedThreads.push({ ...stale, replicaReadAgainAfterRestartMs: round(await until("the replica to be read again", onReplicaNow, 120_000, 100)) });
    }
    report.replicationStopped = stoppedThreads;

    /* ---- the replica fails ---- */
    step("replica failures");
    const newest = await fresh(); // on the primary only while the replica is away, so it shows which server answered
    const read = async (): Promise<{ ms: number; ok: boolean }> => {
      const t = performance.now();
      const ok = await Promise.race([inApiList(newest), sleep(45_000).then(() => null)]);
      return { ms: performance.now() - t, ok: ok === true };
    };
    const several = async (n: number) => { const all = []; for (let i = 0; i < n; i++) all.push(await read()); return { firstMs: round(all[0].ms), ...stats(all.map((x) => x.ms)), answered: all.filter((x) => x.ok).length }; };
    await until("the newest row", () => onReplica(newest));
    await until("the replica to be read", onReplicaNow, 120_000, 100);
    report.healthy = await several(50);
    docker("stop", "-t", "1", names.replica);
    report.replicaStopped = await several(10);
    docker("start", names.replica);
    await answers(port + 1);
    report.replicaBack = await several(10);
    report.replicaReadAgainAfterStartMs = round(await until("the replica to be read again", onReplicaNow, 120_000, 100));
    docker("pause", names.replica); // a server that holds its connections and answers nothing
    try {
      report.replicaFrozen = await several(10);
      await sleep(5000);
      report.replicaFrozenAfter5s = await several(10);
    }
    finally { docker("unpause", names.replica); }
    console.log(JSON.stringify(report, null, 1));
  } finally {
    clearSwitchedStores();
    for (const id of [names.replica, names.primary]) { try { docker("rm", "-f", "-v", id); } catch { /* never started */ } }
    await Promise.race([Promise.all([closeReadOnlyForTests(), ...open.map((d) => d.close().catch(() => undefined))]), sleep(3000)]);
    docker("network", "rm", names.net);
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
