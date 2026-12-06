import crypto from "node:crypto";
import { beforeEach, afterAll, describe, expect, it } from "vitest";
import {
  anchorAuditHead, anchorStatusAsync, audit, auditActionCountsAsync, auditHashAtAsync, auditHeadAsync, auditPublicEntriesAsync, getKeys, getStore, migrate, redactAuditFor,
  resetDbForTests, setAnchorSink, verifyAuditChain, verifyAuditChainAsync, type AnchorRecord,
} from "../../server/civic/core";
import {
  linkPerson, linkPersonAsync, myIssueIds, myIssueIdsAsync, pseudonymsOf, pseudonymsOfAsync, randomVillageReporters, randomVillageReportersAsync,
} from "../../server/civic/core/pseudonyms";
import type { Db } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";
import { MysqlDb, SqliteDb, migrate as migrateData, parseMysqlUrl } from "../../server/data";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/** S-250: the remaining core reads on the async data layer (public audit views, and the identity store's links to issue-store objects). */
const URL_ = process.env.MYSQL_TEST_URL;

beforeEach(() => { resetDbForTests(); migrate(); });
afterAll(() => { setAnchorSink(null); resetDbForTests(); });

/** A sink that only remembers, standing in for an external anchor store. */
function memorySink(): AnchorRecord[] {
  const held: AnchorRecord[] = [];
  setAnchorSink({ kind: "memory", publish: (r) => { held.push(r); }, list: () => [...held] });
  return held;
}

describe("audit reads on the data layer (S-250) @E2E-315", () => {
  it("agree with the synchronous reads on an empty log, a growing one, a redacted one and an anchored one", async () => {
    memorySink();
    expect(await auditHeadAsync()).toBeNull();
    expect(await verifyAuditChainAsync()).toEqual(verifyAuditChain());
    for (let i = 0; i < 4; i++) audit("p1", "thing.do", "thing:" + i, { i });
    audit("p2", "ip.block", "x");
    expect(redactAuditFor("p1")).toBe(4);
    anchorAuditHead();
    audit("p3", "thing.do", "later");
    const last = getStore("audit").prepare("SELECT seq, hash, ts FROM audit_log ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string; ts: string };
    expect(await auditHeadAsync()).toEqual({ ...last, count: last.seq });
    expect(await verifyAuditChainAsync()).toEqual(verifyAuditChain());
    expect((await verifyAuditChainAsync()).ok).toBe(true);
    expect(await auditActionCountsAsync()).toEqual([{ action: "audit.redact", n: 1 }, { action: "ip.block", n: 1 }, { action: "thing.do", n: 5 }]);
    expect(await auditHashAtAsync(999)).toBeNull();
    expect(await anchorStatusAsync()).toMatchObject({ sink: "memory", anchor_matches_chain: true, unanchored_entries: 1, chain_ok: true });
  });

  it("report the same damage as the synchronous verifier: an edited row, a gap, a silent redaction and an anchor that no longer matches", async () => {
    const damage = [
      "UPDATE audit_log SET object = 'other' WHERE seq = 2",
      "DELETE FROM audit_log WHERE seq = 2",
      "UPDATE audit_log SET actor = '[redacted]', redacted = 1 WHERE seq = 1",
      "DELETE FROM audit_log WHERE seq = 3",
    ];
    for (const sql of damage) {
      resetDbForTests(); migrate();
      memorySink();
      for (let i = 0; i < 3; i++) audit("p", "t.x", "o:" + i);
      anchorAuditHead();
      getStore("audit").exec(sql);
      const now = await verifyAuditChainAsync();
      expect(now.ok, sql).toBe(false);
      expect(now, sql).toEqual(verifyAuditChain());
      expect((await anchorStatusAsync()).chain_ok, sql).toBe(false);
    }
  });

  it("never hold a transaction on the audit handle, so the synchronous writer can append while they run", async () => {
    memorySink();
    for (let i = 0; i < 20; i++) audit("p", "t.x", "o:" + i);
    const reads = [verifyAuditChainAsync(), anchorStatusAsync(), auditHeadAsync()] as const;
    // These run while the reads are still pending; a transaction opened by a read would make them throw or be rolled back with it.
    for (let i = 0; i < 5; i++) { audit("p", "t.y", "during:" + i); await Promise.resolve(); }
    const [chain, status, head] = await Promise.all(reads);
    expect(chain.ok).toBe(true);
    expect(status.chain_ok).toBe(true);
    expect(head!.count).toBe(head!.seq);
    expect(verifyAuditChain()).toEqual({ ok: true, checked: 25 });
  });
});

const sqliteAudit = async (): Promise<TestDb> => {
  const db = SqliteDb.open(":memory:");
  await migrateData(db, auditMigrations());
  return { db, done: () => db.close() };
};
const mysqlAudit = async (url: string): Promise<TestDb> => {
  const c = parseMysqlUrl(url);
  const server = { host: c.host, port: c.port, user: c.user, password: c.password };
  const name = "pp_dev1_rd_" + crypto.randomBytes(5).toString("hex");
  const admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 1 });
  await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const db = new MysqlDb({ ...server, database: name, poolSize: 4 });
  await migrateData(db, auditMigrations(), { lockName: name });
  return { db, done: async () => { await db.close(); await admin.run(`DROP DATABASE ${name}`); await admin.close(); } };
};

describe("issue links and pseudonyms on the data layer (S-250) @E2E-314", () => {
  it("the synchronous and async versions read each other's links and give the same answers", async () => {
    const people = ["person-a", "person-b", "person-c"];
    linkPerson(people[0], "issue", "ISS-1", "village-1");
    await linkPersonAsync(people[0], "issue", "ISS-1", "village-1"); // a repeat changes nothing
    await linkPersonAsync(people[0], "issue", "ISS-2", "village-1");
    await linkPersonAsync(people[0], "media", "ISS-1");
    linkPerson(people[1], "issue", "ISS-3", "village-1");
    await linkPersonAsync(people[2], "issue", "ISS-4", "village-2");
    expect((await myIssueIdsAsync(people[0])).sort()).toEqual(["ISS-1", "ISS-2"]);
    for (const p of people) {
      expect((await myIssueIdsAsync(p)).sort()).toEqual(myIssueIds(p).sort());
      expect((await pseudonymsOfAsync(p)).sort()).toEqual(pseudonymsOf(p).sort());
    }
    expect(await pseudonymsOfAsync(people[0])).toHaveLength(5); // actor, IVR, two issues, one media object
    expect((await randomVillageReportersAsync("village-1", 10)).sort()).toEqual(randomVillageReporters("village-1", 10).sort());
    expect((await randomVillageReportersAsync("village-1", 10)).sort()).toEqual([people[0], people[1]]);
    expect(await randomVillageReportersAsync("village-1", 1)).toHaveLength(1);
    expect(await randomVillageReportersAsync("village-1", 0)).toEqual([]);
    expect(await randomVillageReportersAsync("village-9", 5)).toEqual([]);
  });

  const engines: [string, () => Promise<TestDb>][] = [["SQLite", sqliteIdentity], ...(URL_ ? [["MySQL 8.4", () => mysqlIdentity(URL_)] as [string, () => Promise<TestDb>]] : [])];
  for (const [label, make] of engines) {
    it(`works against a data-layer identity schema on ${label}, also inside a transaction that is rolled back`, { timeout: 120_000 }, async () => {
      const { db, done } = await make();
      try {
        await db.run("INSERT INTO persons (id, phone_hash, created_at, last_active_at, eligible_from) VALUES (?,?,?,?,?)", ["p1", "h1", "2026-12-05T00:00:00.000Z", "2026-12-05T00:00:00.000Z", "2026-12-05T00:00:00.000Z"]);
        await db.run("INSERT INTO persons (id, phone_hash, created_at, last_active_at, eligible_from) VALUES (?,?,?,?,?)", ["p2", "h2", "2026-12-05T00:00:00.000Z", "2026-12-05T00:00:00.000Z", "2026-12-05T00:00:00.000Z"]);
        await linkPersonAsync("p1", "issue", "ISS-1", "v", new Date(), db);
        await linkPersonAsync("p1", "issue", "ISS-1", "v", new Date(), db);
        await linkPersonAsync("p1", "issue", "ISS-2", "v", new Date(), db);
        await linkPersonAsync("p2", "issue", "ISS-1", "v", new Date(), db);
        await expect(db.tx(async (t) => {
          await linkPersonAsync("p2", "issue", "ISS-9", "v", new Date(), t);
          expect((await myIssueIdsAsync("p2", t)).sort()).toEqual(["ISS-1", "ISS-9"]);
          throw new Error("roll back");
        })).rejects.toThrow("roll back");
        expect((await myIssueIdsAsync("p1", db)).sort()).toEqual(["ISS-1", "ISS-2"]);
        expect(await myIssueIdsAsync("p2", db)).toEqual(["ISS-1"]);
        expect(await pseudonymsOfAsync("p1", db)).toHaveLength(4);
        expect((await randomVillageReportersAsync("v", 10, db)).sort()).toEqual(["p1", "p2"]);
        expect(await randomVillageReportersAsync("v", 1, db)).toHaveLength(1);
        const stored = await db.get<{ ref_enc: string }>("SELECT ref_enc FROM issue_links WHERE person_id = ?", ["p2"]);
        expect(stored!.ref_enc).not.toContain("ISS-1");
        expect(JSON.parse(getKeys().decrypt("issue-link", stored!.ref_enc))).toEqual({ kind: "issue", ref: "ISS-1" });
      } finally { await done(); }
    });
  }
});

describe("public audit reads against a data-layer audit schema (S-250) @E2E-315", () => {
  const engines: [string, () => Promise<TestDb>][] = [["SQLite", sqliteAudit], ...(URL_ ? [["MySQL 8.4", () => mysqlAudit(URL_)] as [string, () => Promise<TestDb>]] : [])];
  for (const [label, make] of engines) {
    it(`give the head, the redacted page, a hash and the counts on ${label}`, { timeout: 120_000 }, async () => {
      const { db, done } = await make();
      try {
        const repo = new AuditStore(db, getKeys());
        expect(await auditHeadAsync(db)).toBeNull();
        const one = await repo.append("p", "t.x", "o");
        const two = await repo.append("p", "t.y", "o2");
        expect(await auditHeadAsync(db)).toMatchObject({ seq: 2, hash: two.hash, count: 2 });
        expect(await auditActionCountsAsync(db)).toEqual([{ action: "t.x", n: 1 }, { action: "t.y", n: 1 }]);
        expect(await auditHashAtAsync(1, db)).toBe(one.hash);
        expect((await auditPublicEntriesAsync(2, 5, db)).entries).toMatchObject([{ seq: 2, class: "t", prev_hash: one.hash, hash: two.hash }]);
      } finally { await done(); }
    });
  }
});
