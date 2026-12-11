/**
 * S-253 / S-256 start-up switch of the audit log (server/civic/core/auditSwitch.ts), on the SQLite engine (no MySQL).
 * Off by default; on, it continues the chain of the SQLite store without a gap or a fork across a restart; every misconfiguration refuses and
 * leaves the application on the SQLite store.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeAuditDb, anchorAuditHead, anchorAuditHeadAsync, audit, auditAsync, auditWriterActive, drainErasureOutboxAsync, enqueueStoreErasureAsync, getKeys, getStore,
  HttpWitnessAnchorSink, migrate, pendingErasureCountAsync, redactFrozenAuditFor, resetDbForTests, setAnchorSink, useAuditWriter, verifyAuditChain, verifyAuditChainAsync,
} from "../../server/civic/core";
import { computeReadinessAsync, resetObsRegistryForTests } from "../../server/obs";
import { installObservability } from "../../server/shared/observability";
import { jobsStatus, resetJobsForTests, runJob, startJobs, stopJobs } from "../../server/civic/jobs";
import { auditDb, identityDb } from "../../server/civic/core/asyncBridge";
import { AuditSwitchRefused, auditStoreModeFromEnv, enableAuditStore } from "../../server/civic/core/auditSwitch";
import { AUDIT_GENESIS, MysqlDb, SqliteDb, copyTables, migrate as migrateData, type Db } from "../../server/data";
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
/** The redaction user's handle: a second handle to the same database in these SQLite tests (MySQL: another user, see the redactor tests below). */
const withRedactor = (db: Db, extra: Record<string, string> = {}): { env: Record<string, string>; db: Db; redactDb: Db } => ({ env: { ...ON, ...extra }, db, redactDb: db });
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
afterEach(async () => { useAuditWriter(null); setAnchorSink(null); resetObsRegistryForTests(); resetJobsForTests(); vi.restoreAllMocks(); for (const d of open.splice(0)) await d.close(); });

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

    const r = await enableAuditStore(withRedactor(db));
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
    const r2 = await enableAuditStore(withRedactor(again));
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
    const r = await enableAuditStore(withRedactor(db));
    expect(r.head).toEqual({ seq: 0, hash: AUDIT_GENESIS });
    await auditAsync("system", "first", "x:1");
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: true, checked: 1 });
  });

  it("the anchor job and the witness ledger follow the log to the new store", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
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
    await enableAuditStore(withRedactor(db));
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
    const m = await refusal({ env: { ...ON, PP_DB_AUDIT_URL: "mysql://nobody@127.0.0.1:1/none", PP_DB_AUDIT_REDACT_URL: "mysql://nobody_r@127.0.0.1:1/none" } });
    expect(m).toMatch(/cannot be read/);
    await stillOnSqlite();
  }, 30_000);

  it("a target without the audit migrations refuses", async () => {
    const { db } = await target(false);
    expect(await refusal(withRedactor(db))).toMatch(/cannot be read.*audit migrations were run/);
    await stillOnSqlite();
  });

  it("a target without its head row refuses", async () => {
    const { db } = await target();
    await db.run("DELETE FROM audit_head");
    expect(await refusal(withRedactor(db))).toMatch(/audit_head has no row/);
    await stillOnSqlite();
  });

  it("an empty target while the SQLite store has entries refuses: that would restart the chain (a gap)", async () => {
    const { db } = await target();
    expect(await refusal(withRedactor(db))).toMatch(/holds 0 entries but the SQLite audit store holds 3: copy the log first/);
    await stillOnSqlite();
  });

  it("a target behind the SQLite store refuses (entries written there after the copy)", async () => {
    const { db } = await target();
    await copyAcross(db);
    audit("system", "late", "x:1");
    expect(await refusal(withRedactor(db))).toMatch(/holds 3 entries but the SQLite audit store holds 4/);
    await stillOnSqlite();
  });

  it("a target with a different history refuses (a fork)", async () => {
    const { db } = await target(); // no copy: it holds a history of its own
    const other = new AuditStore(db, getKeys());
    for (const a of ["other.one", "other.two", "other.three", "other.four"]) await other.append("system", a, "x:1"); // internally valid, but not this history
    expect(await refusal(withRedactor(db))).toMatch(/chains have forked/);
    await stillOnSqlite();
  });

  it("a target whose log runs beyond its head refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await db.run("UPDATE audit_head SET seq = 2, hash = (SELECT hash FROM audit_log WHERE seq = 2)");
    expect(await refusal(withRedactor(db))).toMatch(/beyond audit_head/);
    await stillOnSqlite();
  });

  it("a head that does not match the log refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await db.run("UPDATE audit_head SET hash = ?", ["0".repeat(64)]);
    expect(await refusal(withRedactor(db))).toMatch(/does not match the log/);
    await stillOnSqlite();
  });

  it("switching twice in one process refuses", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
    expect(await refusal(withRedactor(db))).toMatch(/already switched/);
    expect(auditWriterActive()).toBe(true);
  });
});

/** What the MySQL grants do to the application user (server/data/grants.ts auditGrants): it may SELECT and INSERT audit rows but never UPDATE them. */
function appUser(real: Db): Db {
  const guard = (d: Db): Db => ({
    engine: d.engine,
    get: (q, p) => d.get(q, p), all: (q, p) => d.all(q, p), exec: (q) => d.exec(q),
    run: (q, p) => (/^\s*UPDATE\s+audit_log\b/i.test(q) ? Promise.reject(new Error("UPDATE command denied to user 'pp_audit_app' for table 'audit_log'")) : d.run(q, p)),
    tx: (fn, o) => d.tx((t) => fn(guard(t)), o),
    upsert: (t, r, k, u) => d.upsert(t, r, k, u), forUpdate: (q) => d.forUpdate(q), close: () => d.close(),
  });
  return guard(real);
}
const erase = async (personId: string) => { await enqueueStoreErasureAsync(personId, [], identityDb()); return drainErasureOutboxAsync(); };
const frozen = (seq: number) => getStore("audit").prepare("SELECT actor, object, meta, redacted FROM audit_log WHERE seq = ?").get(seq) as { actor: string; object: string; meta: string; redacted: number };

describe("erasure after the switch runs as the redaction user (S-253)", () => {
  it("the application handle cannot UPDATE, so redaction goes through the separate handle and the outbox finishes", async () => {
    const { db, file } = await target();
    await copyAcross(db);
    const redactor = SqliteDb.open(file); open.push(redactor);
    await enableAuditStore({ env: ON, db: appUser(db), redactDb: redactor });
    await auditAsync("person:gone", "x.y", "thing:9");
    const out = await erase("gone");
    expect(out).toMatchObject({ done: 1, failed: 0, auditRedacted: 1 });
    expect(await pendingErasureCountAsync()).toBe(0);
    expect((await db.get<{ actor: string; redacted: number }>("SELECT actor, redacted FROM audit_log WHERE seq = 4"))).toEqual({ actor: "[redacted]", redacted: 1 });
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: true });
  });

  it("without a redaction handle the application handle is used, which is what fails on MySQL (the outbox row stays, nothing is lost)", async () => {
    const { db } = await target();
    await copyAcross(db);
    useAuditWriter(appUser(db));
    await auditAsync("person:gone", "x.y", "thing:9");
    const out = await erase("gone");
    expect(out).toMatchObject({ done: 0, failed: 1 });
    expect(await pendingErasureCountAsync()).toBe(1);
  });

  it("the switch refuses when PP_DB_AUDIT_REDACT_URL is missing, and says how to fix it", async () => {
    const { db } = await target();
    await copyAcross(db);
    const m = await refusal({ env: ON, db });
    expect(m).toMatch(/PP_DB_AUDIT_REDACT_URL is not set.*pp_audit_redact/);
    expect(auditWriterActive()).toBe(false);
  });

  it("the switch refuses a redaction URL that is not mysql, without repeating it", async () => {
    const m = await refusal({ env: { ...ON, PP_DB_AUDIT_URL: "mysql://app@127.0.0.1:1/pp_audit", PP_DB_AUDIT_REDACT_URL: "hunter2 is not a url" } });
    expect(m).toMatch(/PP_DB_AUDIT_REDACT_URL is not a mysql:\/\/ URL/);
    expect(m).not.toContain("hunter2");
    expect(auditWriterActive()).toBe(false);
  });

  it("the switch refuses a redaction user that is the application user", async () => {
    const url = "mysql://pp_audit_app:pw@127.0.0.1:1/pp_audit";
    const m = await refusal({ env: { ...ON, PP_DB_AUDIT_URL: url, PP_DB_AUDIT_REDACT_URL: url } });
    expect(m).toMatch(/same database user/);
    expect(m).not.toContain("pw");
  });

  it("the switch refuses a redaction handle that cannot UPDATE audit rows (the application user's grants)", async () => {
    const { db } = await target();
    await copyAcross(db);
    expect(await refusal({ env: ON, db, redactDb: appUser(db) })).toMatch(/redaction user cannot read the head and update audit rows/);
    expect(auditWriterActive()).toBe(false);
    expect(legacyRows()).toBe(3);
  });

  it("every handle the switch opened itself is closed on every refusal", async () => {
    const close = vi.spyOn(MysqlDb.prototype, "close").mockResolvedValue(undefined);
    const app = "mysql://pp_audit_app@127.0.0.1:1/pp_audit";
    // the redaction URL is rejected after the application handle was built
    await refusal({ env: { ...ON, PP_DB_AUDIT_URL: app, PP_DB_AUDIT_REDACT_URL: "nope" } });
    expect(close).toHaveBeenCalledTimes(1);
    // same user: both were built
    close.mockClear();
    await refusal({ env: { ...ON, PP_DB_AUDIT_URL: app, PP_DB_AUDIT_REDACT_URL: app } });
    expect(close).toHaveBeenCalledTimes(2);
    // both built, then the database cannot be read
    close.mockClear();
    await refusal({ env: { ...ON, PP_DB_AUDIT_URL: app, PP_DB_AUDIT_REDACT_URL: "mysql://pp_audit_redact@127.0.0.1:1/pp_audit" } });
    expect(close).toHaveBeenCalledTimes(2);
  }, 60_000);
});

describe("erasure after the switch also redacts the frozen SQLite log (S-253)", () => {
  it("blanks the person in the frozen file without a new entry, keeps its chain verifiable, and the next start still switches", async () => {
    const { db } = await target();
    await copyAcross(db);
    const old = legacyHead();
    await enableAuditStore(withRedactor(db));
    expect(frozen(3).actor).toBe("person:p1");

    const out = await erase("p1");
    expect(out).toMatchObject({ done: 1, failed: 0, auditRedacted: 1 });
    expect(frozen(3)).toEqual({ actor: "[redacted]", object: "[redacted]", meta: "{}", redacted: 2 });
    expect(frozen(1).actor).toBe("system"); // others are untouched
    expect(legacyRows()).toBe(3);
    expect(legacyHead()).toEqual(old); // no entry was appended: the chain still ends where the live log continues from
    expect((await db.get<{ redacted: number }>("SELECT redacted FROM audit_log WHERE seq = 3"))!.redacted).toBe(1); // the record is the live log's audit.redact

    // the frozen file on its own (a backup of it, restored in another process) still verifies, synchronously and asynchronously
    useAuditWriter(null);
    expect(verifyAuditChain()).toMatchObject({ ok: true, checked: 3 });
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: true, checked: 3 });
    // and the live log verifies with its own record of the redaction
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: true });

    // a second erasure of the same person finds nothing more; a restart switches again from the unchanged head
    expect(await erase("p1")).toMatchObject({ done: 1, failed: 0, auditRedacted: 0 });
    await enableAuditStore(withRedactor(db));
    await auditAsync("system", "after", "x:1");
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: true });
  });

  it("does not blank a frozen row whose live copy is not redacted yet (no record would exist), and the outbox keeps the row", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
    await expect(redactFrozenAuditFor("p1")).rejects.toThrow(/not yet redacted in the live log/);
    expect(frozen(3).actor).toBe("person:p1");
    const id = await enqueueStoreErasureAsync("p1", [], identityDb());
    const out = await drainErasureOutboxAsync(id, { redactAudit: () => redactFrozenAuditFor("p1") }); // as if the live step had been skipped
    expect(out).toMatchObject({ done: 0, failed: 1 });
    expect(await pendingErasureCountAsync()).toBe(1);
  });

  it("a row marked redacted=1 in the frozen file still needs its own record", async () => {
    resetDbForTests(); migrate();
    audit("person:q", "a.b", "x:1");
    getStore("audit").prepare("UPDATE audit_log SET actor = '[redacted]', object = '[redacted]', meta = '{}', redacted = 1 WHERE seq = 1").run();
    expect(verifyAuditChain()).toMatchObject({ ok: false, reason: expect.stringMatching(/without an audit.redact record/) });
  });

  it("the live log refuses redacted=2: only the frozen SQLite file may carry it", async () => {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
    await db.run("UPDATE audit_log SET actor = '[redacted]', object = '[redacted]', meta = '{}', redacted = 2 WHERE seq = 3");
    expect(await new AuditStore(db, getKeys()).verify()).toMatchObject({ ok: false, brokenAt: 3, reason: expect.stringMatching(/without an audit.redact record/) });
  });
});

describe("empty target head (S-253)", () => {
  it("an empty target whose head is not the genesis hash refuses", async () => {
    resetDbForTests(); migrate();
    const { db } = await target();
    await db.run("UPDATE audit_head SET hash = ? WHERE id = 1", ["f".repeat(64)]);
    expect(await refusal(withRedactor(db))).toMatch(/empty log does not hold the genesis hash/);
    expect(auditWriterActive()).toBe(false);
  });
});

describe("the anchor ledger after the switch (S-253)", () => {
  const T0 = new Date("2026-12-01T00:00:00Z");
  async function switched(fetchFn: typeof fetch): Promise<{ db: Db; sink: HttpWitnessAnchorSink }> {
    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
    const sink = new HttpWitnessAnchorSink("https://witness.invalid/anchor", "secret", { retries: 1, baseDelayMs: 1, fetchFn });
    setAnchorSink(sink);
    return { db, sink };
  }

  it("a ledger insert that fails is neither swallowed nor reported as success: the anchor job fails and nothing is sent", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    const { db, sink } = await switched(f as unknown as typeof fetch);
    await db.exec("DROP TABLE audit_anchors"); // the insert now fails
    await expect(anchorAuditHeadAsync()).rejects.toThrow();
    await expect(sink.publish({ seq: 3, hash: "h", ts: "t" })).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();

    startJobs({ force: true });
    runJob("anchorAuditHead", T0);
    await expect.poll(() => jobsStatus().jobs.find((j) => j.name === "anchorAuditHead")?.lastOk).toBe(false);
    expect(jobsStatus().jobs.find((j) => j.name === "anchorAuditHead")!.lastError).toBeTruthy();
    stopJobs();
  });

  it("a delivery that fails is not an error of the job: the anchor stays pending for the retries", async () => {
    const f = vi.fn(async () => new Response("no", { status: 500 }));
    const { sink } = await switched(f as unknown as typeof fetch);
    expect(await anchorAuditHeadAsync()).toMatchObject({ seq: 3 });
    await expect.poll(() => f.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(async () => sink.pendingCountAsync()).toBe(1);
  });
});

describe("/readyz after the switch (S-253)", () => {
  const deps = { dbPing: () => undefined, migrations: () => ({ registered: 1, applied: 1, pending: [], drift: [] }), jobs: () => ({ started: false, alarm: null, jobs: [] }), demoProvenance: () => [] };

  it("not switched: no extra check; switched: the audit database is checked and a failure makes the server not ready", async () => {
    installObservability({});
    expect(Object.keys((await computeReadinessAsync(deps)).checks)).not.toContain("auditDataStore");
    resetObsRegistryForTests();

    const { db } = await target();
    await copyAcross(db);
    await enableAuditStore(withRedactor(db));
    installObservability({});
    const up = await computeReadinessAsync(deps);
    expect(up.checks.auditDataStore).toEqual({ ok: true });
    expect(up.ok).toBe(true);
    await db.exec("DROP TABLE audit_head");
    const down = await computeReadinessAsync(deps);
    expect(down.checks.auditDataStore).toEqual({ ok: false, detail: "failed" });
    expect(down.ok).toBe(false);
  });
});
