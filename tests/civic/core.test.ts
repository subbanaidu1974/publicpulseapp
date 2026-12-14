import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FileAnchorSink, verifyAuditChain, audit, auditPrivilegedReadAsync, createSessionAsync, getKeys, getSms, migrate, registerMigration, requireAuth, resetDbForTests, setAnchorSink, smsOutbox, DevKeyProvider, recordConsentAsync, redactAuditFor, auditAsync, verifyAuditChainAsync, anchorAuditHeadAsync } from "../../server/civic/core";

beforeEach(() => { resetDbForTests(); migrate(); });

// SQLite only (SQLite migrations): skipped in the MySQL application run, see docs/backend/MYSQL_SUITES.md
describe.skipIf(ON_MYSQL)("core: db and migrations", () => {
  it("migrate() is idempotent and registerMigration runs once per id", async () => {
    registerMigration("core_test_001", "CREATE TABLE core_test (x INTEGER)");
    registerMigration("core_test_001", "CREATE TABLE core_test (x INTEGER)");
    migrate(); migrate();
    expect(await identityDb().get("SELECT COUNT(*) AS c FROM migrations WHERE id = 'core_test_001'")).toEqual({ c: 1 });
    resetDbForTests(); migrate(); migrate(); // fresh memory db re-applies
    expect(await identityDb().get("SELECT COUNT(*) AS c FROM core_test")).toEqual({ c: 0 });
  });
});

describe("core: keys and sms", () => {
  it("HMAC is deterministic per purpose, AES-GCM round-trips and rejects wrong purpose/tamper", () => {
    const k = getKeys();
    expect(k.hmac("phone", "x")).toBe(k.hmac("phone", "x"));
    expect(k.hmac("phone", "x")).not.toBe(k.hmac("other", "x"));
    const c = k.encrypt("phone", "+919876543210");
    expect(c).not.toContain("9876543210");
    expect(k.decrypt("phone", c)).toBe("+919876543210");
    expect(() => k.decrypt("other", c)).toThrow();
    // Flip a character in the middle (always changes real ciphertext bytes; replacing the tail could be a no-op when it already ended in "AA").
    const i = Math.floor(c.length / 2);
    const tampered = c.slice(0, i) + (c[i] === "A" ? "B" : "A") + c.slice(i + 1);
    expect(tampered).not.toBe(c);
    expect(() => k.decrypt("phone", tampered)).toThrow();
    expect(new DevKeyProvider("another-master").hmac("phone", "x")).not.toBe(k.hmac("phone", "x"));
  });
  it("production requires a master key and refuses the dev SMS provider", async () => {
    const env = { n: process.env.NODE_ENV, k: process.env.CIVIC_DEV_MASTER_KEY };
    try {
      delete process.env.CIVIC_DEV_MASTER_KEY;
      process.env.NODE_ENV = "production";
      expect(() => new DevKeyProvider()).toThrow();
      resetDbForTests();
      expect(() => getSms()).toThrow();
    } finally { process.env.NODE_ENV = env.n; if (env.k !== undefined) process.env.CIVIC_DEV_MASTER_KEY = env.k; }
  });
  it("dev SMS goes to the in-memory outbox", async () => {
    await getSms().send("+919876543210", "hello");
    expect(smsOutbox.at(-1)).toMatchObject({ to: "+919876543210", text: "hello" });
  });
});

describe("core: auth", () => {
  it("requireAuth returns JSON 401 without a valid bearer token and sets req.person with one", async () => {
    await identityDb().run("INSERT INTO persons (id, tier, created_at, eligible_from) VALUES ('p1','T1','2026-01-01','2026-01-15')");
    const token = await createSessionAsync("p1");
    const run = async (auth?: string) => {
      let status = 200, body: unknown, nexted = false;
      const req = { headers: auth ? { authorization: auth } : {} } as never as import("express").Request;
      const res = { status(s: number) { status = s; return this; }, json(b: unknown) { body = b; return this; } } as never as import("express").Response;
      await requireAuth(req, res, () => { nexted = true; });
      return { status, body, nexted, person: req.person };
    };
    expect(await run()).toMatchObject({ status: 401, nexted: false });
    expect(await run("Bearer nope")).toMatchObject({ status: 401 });
    expect(await run("Bearer " + token)).toMatchObject({ nexted: true, person: { id: "p1", tier: "T1" } });
  });
});

describe("core: audit log (S-42)", () => {
  it("@E2E-51 tampering with an entry breaks chain verification; deleting rows too", async () => {
    await auditAsync("a", "x.one", "obj:1", { n: 1 }); await auditAsync("b", "x.two", "obj:2", { n: 2 }); await auditAsync("c", "x.three", "obj:3");
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: true, checked: 3 });
    await auditDb().run("UPDATE audit_log SET meta = '{\"n\":99}' WHERE seq = 2");
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: false, brokenAt: 2 });
    resetDbForTests(); migrate();
    await auditAsync("a", "x.one", "obj:1"); await auditAsync("b", "x.two", "obj:2"); await auditAsync("c", "x.three", "obj:3");
    await auditDb().run("UPDATE audit_log SET action = 'x.changed' WHERE seq = 2");
    expect((await verifyAuditChainAsync()).ok).toBe(false);
    resetDbForTests(); migrate();
    await auditAsync("a", "x.one", "obj:1"); await auditAsync("b", "x.two", "obj:2"); await auditAsync("c", "x.three", "obj:3");
    await auditDb().run("DELETE FROM audit_log WHERE seq = 2");
    expect(await verifyAuditChainAsync()).toMatchObject({ ok: false, brokenAt: 2 });
  });

  it("@E2E-51 a privileged read is itself logged", async () => {
    await auditPrivilegedReadAsync("officer-7", "person:abc", "grievance review");
    const row = await auditDb().get("SELECT actor, action, object, meta FROM audit_log WHERE action = 'read.sensitive'") as { actor: string; object: string; meta: string };
    expect(row.actor).toBe("officer-7");
    expect(row.object).toBe("person:abc");
    expect(JSON.parse(row.meta)).toEqual({ purpose: "grievance review" });
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });

  it("@E2E-51 an external anchor detects truncation that leaves the chain internally valid", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "civic-anchor-"));
    setAnchorSink(new FileAnchorSink(path.join(dir, "anchors.jsonl")));
    for (let i = 0; i < 4; i++) await auditAsync("a", "step", "obj:" + i);
    const rec = await anchorAuditHeadAsync();
    expect(rec!.seq).toBe(4);
    expect((await verifyAuditChainAsync()).ok).toBe(true);
    await auditDb().run("DELETE FROM audit_log WHERE seq > 2"); // attacker drops the tail; remaining chain is valid
    const v = await verifyAuditChainAsync();
    expect(v.ok).toBe(false);
    expect(v.anchorMismatch).toBe(4);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("redaction replaces content but the chain still verifies; forging the redacted flag is caught", async () => {
    await auditAsync("p9", "x", "person:p9", { a: 1 }); await auditAsync("other", "y", "obj");
    await recordConsentAsync("p9", "signup", "v1");
    expect(ON_MYSQL ? await new AuditStore(auditDb(), getKeys()).redactFor("p9") : redactAuditFor("p9")).toBe(2);
    expect((await verifyAuditChainAsync()).ok).toBe(true);
    expect(JSON.stringify(await auditDb().all("SELECT * FROM audit_log"))).not.toContain("p9");
    await auditDb().run("UPDATE audit_log SET redacted = 1, actor = '[redacted]' WHERE seq = 2");
    expect((await verifyAuditChainAsync()).ok).toBe(false);
  });
});

import express from "express";
import { grantRoleAsync, hasRoleAsync, listRolesAsync, requireRole, revokeRoleAsync, runInTransaction } from "../../server/civic/core";
import { auditDb, identityDb } from "../../server/civic/core/asyncBridge";
import { ON_MYSQL } from "./mysqlapp/tables";
import { AuditStore } from "../../server/data/repos/audit";

async function mkPerson(id: string) {
  await identityDb().run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?, ?, ?)", [id, new Date().toISOString(), new Date().toISOString()]);
}

describe("core: roles", () => {
  it("only system or an admin can grant; grants are audited, scoped and revocable", async () => {
    await mkPerson("admin1"); await mkPerson("off1"); await mkPerson("rando");
    await expect(grantRoleAsync("rando", "off1", "officer")).rejects.toThrow();
    await grantRoleAsync("system", "admin1", "admin");
    await grantRoleAsync("admin1", "off1", "officer", "village:123");
    expect(await hasRoleAsync("off1", "officer")).toBe(true);
    expect(await hasRoleAsync("off1", "officer", "village:123")).toBe(true);
    expect(await hasRoleAsync("off1", "officer", "village:999")).toBe(false);
    expect(await hasRoleAsync("off1", "moderator")).toBe(false);
    await grantRoleAsync("admin1", "off1", "moderator");
    expect(await hasRoleAsync("off1", "moderator", "anywhere")).toBe(true); // unscoped covers all
    expect(await listRolesAsync("off1")).toEqual([{ role: "moderator", jurisdiction: null }, { role: "officer", jurisdiction: "village:123" }]);
    const rows = await auditDb().all("SELECT action FROM audit_log WHERE action LIKE 'role.%'") as { action: string }[];
    expect(rows.length).toBe(3);
    await expect(revokeRoleAsync("rando", "off1", "officer")).rejects.toThrow("only an admin");
    expect(await hasRoleAsync("off1", "officer")).toBe(true);
    await revokeRoleAsync("admin1", "off1", "officer");
    expect(await hasRoleAsync("off1", "officer")).toBe(false);
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });

  it("requireRole returns 401 without a session, 403 without the role, passes with it", async () => {
    await mkPerson("o2"); await mkPerson("u2");
    await grantRoleAsync("system", "o2", "officer");
    const app = express();
    app.get("/x", requireRole("officer"), (req, res) => res.json({ id: req.person!.id, roles: req.person!.roles }));
    const srv = await new Promise<import("http").Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const url = `http://127.0.0.1:${(srv.address() as import("net").AddressInfo).port}/x`;
      const get = (t?: string) => fetch(url, { headers: t ? { authorization: "Bearer " + t } : {} });
      expect((await get()).status).toBe(401);
      expect((await get(await createSessionAsync("u2"))).status).toBe(403);
      const ok = await get(await createSessionAsync("o2"));
      expect(ok.status).toBe(200);
      expect((await ok.json()).roles).toEqual(["officer"]);
    } finally { srv.close(); }
  });
});

// SQLite only (the synchronous handle's transactions and audit()): skipped in the MySQL application run, see docs/backend/MYSQL_SUITES.md
describe.skipIf(ON_MYSQL)("core: transactions", () => {
  it("runInTransaction rolls back everything incl. audit rows on throw, and nests via savepoints", async () => {
    const n = async () => (await auditDb().get("SELECT COUNT(*) AS c FROM audit_log") as { c: number }).c;
    expect(() => runInTransaction(() => { audit("a", "x.one", "o"); throw new Error("fail"); })).toThrow("fail");
    expect(await n()).toBe(0);
    runInTransaction(() => {
      audit("a", "x.keep", "o");
      expect(() => runInTransaction(() => { audit("a", "x.drop", "o"); throw new Error("inner"); })).toThrow("inner");
    });
    expect(await n()).toBe(1);
    expect(verifyAuditChain().ok).toBe(true);
  });
});
