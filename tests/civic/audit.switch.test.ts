/**
 * S-253 / S-256 start-up switch of the audit log (server/civic/core/auditSwitch.ts), on the SQLite engine (no MySQL).
 * Off by default; on, it continues the chain of the SQLite store without a gap or a fork across a restart; every misconfiguration refuses and
 * leaves the application on the SQLite store.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activeAuditDb, anchorAuditHead, anchorAuditHeadAsync, audit, auditAsync, auditWriterActive, getKeys, getStore, HttpWitnessAnchorSink, migrate, resetDbForTests,
  setAnchorSink, useAuditWriter, verifyAuditChain, verifyAuditChainAsync,
} from "../../server/civic/core";
import { auditDb } from "../../server/civic/core/asyncBridge";
import { AuditSwitchRefused, auditStoreModeFromEnv, enableAuditStore } from "../../server/civic/core/auditSwitch";
import { AUDIT_GENESIS, SqliteDb, copyTables, migrate as migrateData, type Db } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "civic-auditswitch-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ON = { PP_AUDIT_STORE: "data" };
const legacyRows = (): number => (getStore("audit").prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c;
const legacyHead = (): { seq: number; hash: string } => getStore("audit").prepare("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string };
const open: Db[] = [];
let n = 0;
async function target(migrated = true): Promise<{ db: Db; file: string }> {
  const file = path.join(tmp, `audit-${++n}.db`);
  const db = SqliteDb.open(file); open.push(db);
  if (migrated) await migrateData(db, auditMigrations());
  return { db, file };
}
/** What the cutover does before the switch: copy the log, then adopt the head. */
async function copyAcross(db: Db): Promise<void> {
  await copyTables(auditDb(), db, ["audit_log", "audit_anchors"]);
  await new AuditStore(db, getKeys()).adoptHead();
}
const refusal = async (opts: Parameters<typeof enableAuditStore>[0]): Promise<string> => {
  try { await enableAuditStore(opts); } catch (e) { expect(e).toBeInstanceOf(AuditSwitchRefused); return (e as Error).message; }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  resetDbForTests(); migrate();
  audit("system", "test.one", "thing:1", { a: 1 });
  audit("system", "test.two", "thing:2");
  audit("person:p1", "test.three", "thing:3", { b: 2 });
});
afterEach(async () => { useAuditWriter(null); setAnchorSink(null); for (const d of open.splice(0)) await d.close(); });

describe("PP_AUDIT_STORE is off by default (S-253)", () => {
  it.each([[{}], [{ PP_AUDIT_STORE: "" }], [{ PP_AUDIT_STORE: "sqlite" }], [{ PP_AUDIT_STORE: " SQLite " }]])("%j changes nothing", async (env) => {
    const { db } = await target();
    const before = legacyRows();
    const r = await enableAuditStore({ env, db });
    expect(r).toEqual({ mode: "sqlite" });
    expect(auditWriterActive()).toBe(false);
    expect(activeAuditDb()).toBeNull();
    audit("system", "still.sync", "x:1");
    await auditAsync("system", "still.async", "x:2");
    expect(legacyRows()).toBe(before + 2);
    expect((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log"))!.c).toBe(0); // the target was not even touched
    expect(verifyAuditChain().ok).toBe(true);
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });

  it("without any env argument it reads process.env, where nothing is set in the tests", async () => {
    expect(auditStoreModeFromEnv()).toBe("sqlite");
    expect(await enableAuditStore()).toEqual({ mode: "sqlite" });
  });
});

describe("PP_AUDIT_STORE=data continues the chain (S-253)", () => {
  it("copy, switch, write, restart, write: one chain from the old head, valid at every step", async () => {
    const { db, file } = await target();
    await copyAcross(db);
    const old = legacyHead();
    expect(old.seq).toBe(3);

    const r = await enableAuditStore({ env: ON, db });
    expect(r).toMatchObject({ mode: "data", engine: "sqlite", head: old, legacyHead: old });
    expect(auditWriterActive()).toBe(true);
    expect(activeAuditDb()).toBe(db);
    expect(auditDb()).toBe(db); // reads follow the writes

    await auditAsync("person:p2", "after.switch", "thing:4", { c: 3 });
    const first = (await db.get<{ seq: number; prev_hash: string }>("SELECT seq, prev_hash FROM audit_log WHERE seq = 4"))!;
    expect(first.prev_hash).toBe(old.hash); // continues the existing head: no gap, no fork
    expect(legacyRows()).toBe(3); // the SQLite store is frozen
    expect(() => audit("x", "y", "z")).toThrow(/auditAsync/);
    expect(() => verifyAuditChain()).toThrow(/verifyAuditChainAsync/);
    expect(() => anchorAuditHead()).toThrow(/anchorAuditHeadAsync/);
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: true, checked: 4 });
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: true, checked: 4 });

    // Restart: the process forgets the writer, the target is reopened from its file, the SQLite store is as the first process left it.
    useAuditWriter(null);
    await db.close(); open.splice(open.indexOf(db), 1);
    const again = SqliteDb.open(file); open.push(again);
    const r2 = await enableAuditStore({ env: ON, db: again });
    expect(r2.head!.seq).toBe(4); // the target is ahead of the frozen SQLite store, which is the normal state after a restart
    expect(r2.legacyHead).toEqual(old);
    await auditAsync("system", "after.restart", "thing:5");
    await auditAsync("system", "after.restart", "thing:6");
    const check = await new AuditStore(again, getKeys()).verify();
    expect(check).toMatchObject({ ok: true, checked: 6 });
    expect((await again.all<{ action: string }>("SELECT action FROM audit_log ORDER BY seq")).map((x) => x.action)).toEqual(["test.one", "test.two", "test.three", "after.switch", "after.restart", "after.restart"]);
    expect(legacyRows()).toBe(3);
  });

  it("an empty SQLite log needs no copy: the target starts the chain", async () => {
    resetDbForTests(); migrate();
    const { db } = await target();
    const r = await enableAuditStore({ env: ON, db });
    expect(r.head).toEqual({ seq: 0, hash: AUDIT_GENESIS });
    await auditAsync("system", "first", "x:1");
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: true, checked: 1 });
  });

  it("the anchor job and the witness ledger follow the log to the new store", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore({ env: ON, db });
    const sink = new HttpWitnessAnchorSink("https://witness.invalid/anchor", "secret", { retries: 1, fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch });
    setAnchorSink(sink);
    await auditAsync("system", "more", "x:1");
    const rec = await anchorAuditHeadAsync();
    expect(rec).toMatchObject({ seq: 4 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await sink.listAsync(db)).toMatchObject([{ seq: 4, hash: rec!.hash }]);
    expect(await sink.pendingCountAsync()).toBe(0);
    expect((await verifyAuditChainAsync()).ok).toBe(true); // checked against that anchor
    expect(() => sink.list()).toThrow(/listAsync/);
  });

  it("an erasure after the switch redacts in the new log", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore({ env: ON, db });
    await auditAsync("person:gone", "x.y", "thing:9");
    expect(await new AuditStore(db, getKeys()).redactFor("gone")).toBe(1);
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });
});

describe("misconfiguration fails closed (S-253)", () => {
  const stillOnSqlite = async (): Promise<void> => {
    expect(auditWriterActive()).toBe(false);
    const before = legacyRows();
    audit("system", "still.here", "x:1");
    expect(legacyRows()).toBe(before + 1);
    expect(verifyAuditChain().ok).toBe(true);
  };

  it("an unknown PP_AUDIT_STORE value refuses, whatever the case", async () => {
    for (const v of ["on", "true", "1", "mysql", "dtaa"]) expect(await refusal({ env: { PP_AUDIT_STORE: v } }), v).toMatch(/must be "data" or "sqlite"/);
    expect(() => auditStoreModeFromEnv({ PP_AUDIT_STORE: "yes" })).toThrow(AuditSwitchRefused);
    await stillOnSqlite();
  });

  it("data without PP_DB_AUDIT_URL refuses", async () => {
    expect(await refusal({ env: ON })).toMatch(/PP_DB_AUDIT_URL is not set/);
    await stillOnSqlite();
  });

  it("a PP_DB_AUDIT_URL that is not a mysql URL refuses, and its value is not repeated", async () => {
    const m = await refusal({ env: { ...ON, PP_DB_AUDIT_URL: "hunter2 is not a url" } });
    expect(m).toMatch(/PP_DB_AUDIT_URL is not a mysql:\/\/ URL/);
    expect(m).not.toContain("hunter2");
    await stillOnSqlite();
  });

  it("a database that cannot be reached refuses (a closed port on this machine; nothing else is contacted)", async () => {
    const m = await refusal({ env: { ...ON, PP_DB_AUDIT_URL: "mysql://nobody@127.0.0.1:1/none" } });
    expect(m).toMatch(/cannot be read/);
    await stillOnSqlite();
  }, 30_000);

  it("a target without the audit migrations refuses", async () => {
    const { db } = await target(false);
    expect(await refusal({ env: ON, db })).toMatch(/cannot be read.*audit migrations were run/);
    await stillOnSqlite();
  });

  it("a target without its head row refuses", async () => {
    const { db } = await target();
    await db.run("DELETE FROM audit_head");
    expect(await refusal({ env: ON, db })).toMatch(/audit_head has no row/);
    await stillOnSqlite();
  });

  it("an empty target while the SQLite store has entries refuses: that would restart the chain (a gap)", async () => {
    const { db } = await target();
    expect(await refusal({ env: ON, db })).toMatch(/holds 0 entries but the SQLite audit store holds 3: copy the log first/);
    await stillOnSqlite();
  });

  it("a target behind the SQLite store refuses (entries written there after the copy)", async () => {
    const { db } = await target();
    await copyAcross(db);
    audit("system", "late", "x:1");
    expect(await refusal({ env: ON, db })).toMatch(/holds 3 entries but the SQLite audit store holds 4/);
    await stillOnSqlite();
  });

  it("a target with a different history refuses (a fork)", async () => {
    const { db } = await target(); // no copy: it holds a history of its own
    const other = new AuditStore(db, getKeys());
    for (const a of ["other.one", "other.two", "other.three", "other.four"]) await other.append("system", a, "x:1"); // internally valid, but not this history
    expect(await refusal({ env: ON, db })).toMatch(/chains have forked/);
    await stillOnSqlite();
  });

  it("a target whose log runs beyond its head refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await db.run("UPDATE audit_head SET seq = 2, hash = (SELECT hash FROM audit_log WHERE seq = 2)");
    expect(await refusal({ env: ON, db })).toMatch(/beyond audit_head/);
    await stillOnSqlite();
  });

  it("a head that does not match the log refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await db.run("UPDATE audit_head SET hash = ?", ["0".repeat(64)]);
    expect(await refusal({ env: ON, db })).toMatch(/does not match the log/);
    await stillOnSqlite();
  });

  it("switching twice in one process refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore({ env: ON, db });
    expect(await refusal({ env: ON, db })).toMatch(/already switched/);
    expect(auditWriterActive()).toBe(true);
  });
});
