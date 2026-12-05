import { describe, expect, it } from "vitest";
import { ProviderKeys, SmsLedger, countRows, emptyTable, hashPage, issueLinkRows, replaceHash, replaceIssueLink, staffIds } from "../../server/data/repos/providers";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/** SMS ledger, key registry and key-rotation statements on the data layer (S-250): SQLite always, MySQL 8.4 with MYSQL_TEST_URL. */
const T = Date.UTC(2026, 11, 5); // millisecond timestamps are larger than 32 bits
const msg = (idem: string, at = T) => ({ idem_key: idem, phone_hash: "h", payload_enc: "enc", template_id: null, segments: 2, at });

function suite(label: string, make: () => Promise<TestDb>): void {
  describe(`provider records on ${label} (S-250) @E2E-310`, { timeout: 120_000 }, () => {
    it("one idempotency key is one message, also when two sends arrive together", async () => {
      const { db, done } = await make();
      try {
        const l = new SmsLedger(db);
        expect((await Promise.all([l.insert(msg("a")), l.insert(msg("a")), l.insert(msg("a"))])).filter(Boolean)).toHaveLength(1);
        expect(await l.get("a")).toMatchObject({ status: "pending", attempts: 0, segments: 2, created_at: T, next_attempt_at: T });
        expect(await l.get("missing")).toBeUndefined();
      } finally { await done(); }
    });

    it("retry, dead letter, requeue, receipts, counts, spend and purge", async () => {
      const { db, done } = await make();
      try {
        const l = new SmsLedger(db);
        for (const [i, id] of ["a", "b", "c"].entries()) await l.insert(msg(id, T + i));
        await l.retryLater("a", 1, T + 50, "http:500", T + 10);
        expect(await l.due(T + 49)).toEqual(["b", "c"]);
        expect(await l.due(T + 50)).toEqual(["b", "c", "a"]);
        await l.dead("b", 2, "http:400", T + 20);
        await l.accepted("c", { status: "queued", messageId: "m-c", attempts: 1, costMicro: 500_000, costKnown: true, currency: "INR", error: null, at: T + 30 });
        expect(await l.counts()).toEqual({ pending: 0, retrying: 1, dead: 1 });
        expect(await l.spend(0, T + 100)).toEqual({ messages: 1, segments: 2, micro: 500_000, unknown: 0 });
        expect(await l.deadLetters(10)).toEqual([{ idem_key: "b", template_id: null, attempts: 2, last_error: "http:400", created_at: T + 1, has: true }]);
        expect(await db.tx(async (t) => (await new SmsLedger(t).lockByMessageId("m-c"))?.idem_key)).toBe("c");
        await l.setStatus("c", "sent", T + 40);
        await l.failedByReceipt("c", "DND", T + 41);
        expect(await l.get("c")).toMatchObject({ status: "failed", payload_enc: null, last_error: "DND" });
        expect(await l.requeue("c", T + 60)).toBe(false);
        expect(await l.requeue("b", T + 60)).toBe(true);
        await l.dead("b", 1, "x", T + 70);
        expect(await l.purge(T + 71, 0)).toEqual({ payloads: 1, rows: 0 });
        expect(await l.requeue("b", T + 80)).toBe(false);
        expect(await l.purge(0, T + 100)).toEqual({ payloads: 0, rows: 2 }); // the one still waiting for a retry stays
        expect(await l.counts()).toEqual({ pending: 0, retrying: 1, dead: 0 });
      } finally { await done(); }
    });

    it("stores wrapped keys once per purpose and version and retires them", async () => {
      const { db, done } = await make();
      try {
        const k = new ProviderKeys(db);
        const row = { purpose: "phone", version: 1, kek_id: "kek", wrapped: "w1", created_at: T, retired_at: null };
        await k.put(row); await k.put({ ...row, version: 2, wrapped: "w2" });
        await expect(k.put(row)).rejects.toMatchObject({ kind: "unique" });
        await k.retire("phone", 1, T + 5);
        expect(await k.list()).toEqual([{ ...row, retired_at: T + 5 }, { ...row, version: 2, wrapped: "w2" }]);
      } finally { await done(); }
    });

    it("walks a hash column in key order and replaces a hash only while its source is unchanged", async () => {
      const { db, done } = await make();
      try {
        for (const id of ["p3", "p1", "p2"]) await db.run("INSERT INTO persons (id, phone_hash, phone_enc, tier, role, flags, created_at, eligible_from) VALUES (?,?,?,'T0','citizen','[]','t','t')", [id, "old-" + id, "enc-" + id]);
        const t = { table: "persons", key: "id", hash: "phone_hash", enc: "phone_enc" };
        expect(await hashPage(db, t, "", 2)).toEqual([{ k: "p1", h: "old-p1", e: "enc-p1" }, { k: "p2", h: "old-p2", e: "enc-p2" }]);
        expect((await hashPage(db, t, "p2", 2)).map((r) => r.k)).toEqual(["p3"]);
        expect(await replaceHash(db, t, "p1", "enc-p1", "new", "enc2")).toBe(1);
        expect(await replaceHash(db, t, "p2", "someone-changed-it", "new", "enc2")).toBe(0);
        expect(await countRows(db, "persons")).toBe(3);
        await db.run("INSERT INTO issue_links (person_id, link_key, kind, ref_enc, ts) VALUES ('p1','k1','issue','r','t')");
        expect(await replaceIssueLink(db, "p1", "k1", "k2", "r2")).toBe(1);
        expect(await issueLinkRows(db)).toEqual([{ person_id: "p1", link_key: "k2", kind: "issue", ref_enc: "r2" }]);
        await db.run("INSERT INTO roles (person_id, role, granted_by, granted_at) VALUES ('p1','moderator','system','t')");
        expect(await staffIds(db)).toEqual(["p1"]);
        await emptyTable(db, "issue_links");
        expect(await countRows(db, "issue_links")).toBe(0);
        expect(() => hashPage(db, { ...t, table: "persons; DROP" }, "", 1)).toThrow(/unsafe/);
      } finally { await done(); }
    });
  });
}

suite("SQLite", sqliteIdentity);
const url = process.env.MYSQL_TEST_URL;
if (url) suite("MySQL", () => mysqlIdentity(url));
