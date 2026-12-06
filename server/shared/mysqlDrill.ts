/**
 * Timed backup and restore drill on SYNTHETIC data (S-273). It creates its own databases (name = prefix + random), fills them, backs them up,
 * restores into a new database, compares row counts and content digests (server/data/copy.ts), and, where mysqlbinlog exists, rolls a second
 * restore forward to a moment before a simulated accident. It drops what it created and touches nothing else.
 * The durations describe the machine and data size they were measured on, nothing else.
 */
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { digestTable, MysqlDb, verifyTables, type Db } from "../data";
import { backupDatabases, databaseName, restoreDatabase, restoreToPointInTime, type CreateDatabase, type ServerLogin, type TableCheck, type Tools } from "./mysqlBackup";

/** The proposal in S-273; the owner has not confirmed any target. */
export const PROPOSED_TARGETS = { lossMinutes: 5, recoveryMinutes: 60, status: "proposed, unconfirmed" } as const;

export const openServer = (login: ServerLogin, database: string): MysqlDb => new MysqlDb({ ...login, database, poolSize: 2 });
export const createDatabaseOn = (admin: Db): CreateDatabase => async (name) => { await admin.run(`CREATE DATABASE \`${databaseName(name)}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`); };
export const binaryLogsOf = (admin: Db) => async (): Promise<string[]> => (await admin.all<{ Log_name: string }>("SHOW BINARY LOGS")).map((r) => r.Log_name);

export async function tablesOfDatabase(db: Db): Promise<string[]> {
  return (await db.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name")).map((r) => r.n);
}

export async function tableChecks(db: Db): Promise<TableCheck[]> {
  const out: TableCheck[] = [];
  for (const table of await tablesOfDatabase(db)) {
    const cols = (await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [table])).map((r) => r.n);
    out.push(await digestTable(db, table, cols));
  }
  return out;
}
const differences = (want: TableCheck[], got: TableCheck[]): string[] => {
  const have = new Map(got.map((t) => [t.table, t]));
  return [...want.filter((w) => have.get(w.table)?.digest !== w.digest || have.get(w.table)?.rows !== w.rows).map((w) => `${w.table}: ${w.rows} rows expected, ${have.get(w.table)?.rows ?? "no table"} found or content differs`),
    ...got.filter((g) => !want.some((w) => w.table === g.table)).map((g) => `${g.table}: not expected`)];
};

async function seed(db: Db, from: number, count: number): Promise<void> {
  const BATCH = 500;
  for (let at = from; at < from + count; at += BATCH) {
    const n = Math.min(BATCH, from + count - at);
    const issues: (string | number)[] = [], events: string[] = [];
    for (let i = at; i < at + n; i++) {
      issues.push(`synthetic-${i}`, new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), i % 3 ? "open" : "closed", `synthetic row ${i} పరీక్ష '"\\ ${crypto.randomBytes(40).toString("hex")}`, i);
      events.push(`synthetic-${i}`, "created");
    }
    await db.tx(async (t) => {
      await t.run(`INSERT INTO drill_item (id, created_at, status, body, n) VALUES ${Array(n).fill("(?, ?, ?, ?, ?)").join(", ")}`, issues);
      await t.run(`INSERT INTO drill_event (item_id, kind) VALUES ${Array(n).fill("(?, ?)").join(", ")}`, events);
    });
  }
}

export interface DrillReport {
  ok: boolean; problems: string[]; rows: number; dumpBytes: number;
  stepsMs: Record<string, number>;
  /** authenticate + restore + compare: what a recovery from this backup would take for this much data on this machine */
  recoveryMs: number;
  pointInTime: { ran: false; reason: string } | { ran: true; ok: boolean; problems: string[]; ms: number };
  targets: typeof PROPOSED_TARGETS;
}

export async function runDrill(o: { login: ServerLogin; tools: Tools; dir: string; key: Buffer; prefix: string; rows?: number }): Promise<DrillReport> {
  const rows = Math.max(1, o.rows ?? 20_000);
  const id = crypto.randomBytes(4).toString("hex");
  const [source, restored, rolled] = ["src", "res", "pit"].map((k) => databaseName(`${o.prefix}drill_${k}_${id}`));
  const admin = openServer(o.login, "mysql");
  const made: string[] = [], open: Db[] = [];
  const create: CreateDatabase = async (name) => { await createDatabaseOn(admin)(name); made.push(name); };
  const use = (name: string): Db => { const d = openServer(o.login, name); open.push(d); return d; };
  const stepsMs: Record<string, number> = {};
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => { const t0 = Date.now(); try { return await fn(); } finally { stepsMs[name] = Date.now() - t0; } };
  try {
    await create(source);
    const src = use(source);
    await step("seed", async () => {
      await src.exec("CREATE TABLE drill_item (id VARCHAR(40) NOT NULL PRIMARY KEY, created_at VARCHAR(24) NOT NULL, status VARCHAR(16) NOT NULL, body TEXT NOT NULL, n BIGINT NOT NULL) ENGINE=InnoDB; CREATE TABLE drill_event (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, item_id VARCHAR(40) NOT NULL, kind VARCHAR(24) NOT NULL) ENGINE=InnoDB; CREATE TABLE drill_blob (id INT NOT NULL PRIMARY KEY, payload VARBINARY(64) NOT NULL, note VARCHAR(100) NULL) ENGINE=InnoDB");
      await seed(src, 0, rows);
      await src.run("INSERT INTO drill_blob (id, payload, note) VALUES (1, UNHEX('00FF10270A0D1A5C'), NULL), (2, UNHEX('DEADBEEF'), '')");
    });
    const before = await step("checksum", () => tableChecks(src));
    const set = await step("backup", () => backupDatabases({ tools: o.tools, databases: [source], dir: o.dir, key: o.key, checks: async () => before }));
    const into = { tools: o.tools, manifestFile: set.manifestFile, database: source, key: o.key, create };
    await step("restore", () => restoreDatabase({ ...into, into: restored }));
    const res = use(restored);
    const problems = await step("compare", async () => {
      const verdict = await verifyTables(src, res, await tablesOfDatabase(src));
      return [...verdict.tables.filter((t) => !t.same).map((t) => `${t.table}: source ${t.from.rows} rows, restored ${t.to.rows}, content differs`), ...differences(before, await tableChecks(res))];
    });

    let pointInTime: DrillReport["pointInTime"];
    if (!(await o.tools.has("mysqlbinlog"))) pointInTime = { ran: false, reason: `mysqlbinlog is not available (${o.tools.where})` };
    else {
      // changes after the backup that must survive, then an accident that must not
      await seed(src, rows, 100);
      await delay(1500);
      const until = new Date(String((await admin.get<{ t: string }>("SELECT UTC_TIMESTAMP(3) AS t"))!.t).replace(" ", "T") + "Z");
      const wanted = await tableChecks(src);
      await delay(1500);
      await src.run("DELETE FROM drill_item");
      const t0 = Date.now();
      try {
        await restoreToPointInTime({ ...into, into: rolled, until, binaryLogs: binaryLogsOf(admin) });
        const off = differences(wanted, await tableChecks(use(rolled)));
        pointInTime = { ran: true, ok: off.length === 0, problems: off, ms: Date.now() - t0 };
      } catch (e) { pointInTime = { ran: true, ok: false, problems: [(e as Error).message], ms: Date.now() - t0 }; }
    }
    return {
      ok: problems.length === 0 && (!pointInTime.ran || pointInTime.ok), problems, rows, dumpBytes: set.manifest.databases[0].plainBytes, stepsMs,
      recoveryMs: stepsMs.restore + stepsMs.compare, pointInTime, targets: PROPOSED_TARGETS,
    };
  } finally {
    for (const d of open) await d.close().catch(() => undefined);
    for (const name of made) await admin.run(`DROP DATABASE IF EXISTS \`${name}\``).catch((e) => console.error(`drill: could not drop ${name}: ${(e as Error).message}`));
    await admin.close().catch(() => undefined);
  }
}
