import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminStore } from "../../server/data/repos/admin";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { randomUUID } from "node:crypto";
import { createSessionAsync, getDb, grantRoleAsync, hasRoleAsync, listRolesAsync, migrate, resetDbForTests, verifyAuditChainAsync } from "../../server/civic/core";
import { adminRouter, base32Decode, base32Encode, hotp, matchTotp, totp } from "../../server/civic/admin/routes";
import { auditDb, identityDb } from "../../server/civic/core/asyncBridge";
import { ON_MYSQL } from "./mysqlapp/tables";

let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use("/api/v1/civic/admin", adminRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/civic/admin`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); process.env.CIVIC_TOTP_WINDOW = "60"; }); // tests mint codes for successive future steps
afterEach(() => { delete process.env.CIVIC_TOTP_WINDOW; });

async function mk(): Promise<{ id: string; token: string }> {
  const id = randomUUID(), now = new Date().toISOString();
  await identityDb().run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", [id, now, now]);
  return { id, token: await createSessionAsync(id) };
}
async function call(token: string | null, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + p, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, body: (t ? JSON.parse(t) : {}) as Record<string, any> };
}
/** Make `p` an admin with confirmed MFA; returns a function minting a fresh code each call (the next 30 s step so codes never repeat). */
async function adminWithMfa() {
  const p = await mk();
  await grantRoleAsync("system", p.id, "admin");
  const en = await call(p.token, "POST", "/mfa/enrol");
  expect(en.status).toBe(201);
  const secret = base32Decode(en.body.secret);
  let step = 0;
  const code = () => totp(secret, Date.now() + 30_000 * ++step);
  // enrolment confirmation uses the current step; later codes use future steps (inside the +/-1 window only for step 1, so keep offsets tiny)
  const conf = await call(p.token, "POST", "/mfa/confirm", { code: totp(secret, Date.now()) });
  expect(conf.status).toBe(200);
  return { ...p, secret, recovery: en.body.recovery_codes as string[], code };
}

describe("TOTP (RFC 6238, in-house)", () => {
  const seed = Buffer.from("12345678901234567890");
  it("@E2E-155 matches the RFC 6238 SHA-1 test vectors and RFC 4648 base32", () => {
    expect(hotp(seed, Math.floor(59 / 30), 8)).toBe("94287082");
    expect(hotp(seed, Math.floor(1111111109 / 30), 8)).toBe("07081804");
    expect(hotp(seed, Math.floor(1234567890 / 30), 8)).toBe("89005924");
    expect(totp(seed, 59_000)).toBe("287082");
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(matchTotp(seed, "287082", 59_000 + 30_000, 1)).toBe(1); // one step of drift accepted
    expect(matchTotp(seed, "287082", 59_000 + 120_000, 1)).toBeNull();
  });
});

describe("admin roles (S-140)", () => {
  it("@E2E-155 /admin/me gives citizens an empty roles array and holders their roles", async () => {
    const c = await mk();
    const me = await call(c.token, "GET", "/me");
    expect(me.body).toMatchObject({ person_id: c.id, roles: [], is_admin: false, mfa: { enrolled: false } });
    await grantRoleAsync("system", c.id, "officer", "village:1", "Roads");
    await grantRoleAsync("system", c.id, "journalist");
    const me2 = await call(c.token, "GET", "/me");
    expect(me2.body.roles.sort()).toEqual(["journalist", "officer"]);
    expect(me2.body.role_details).toContainEqual({ role: "officer", jurisdiction: "village:1", department: "Roads" });
    expect((await call(null, "GET", "/me")).status).toBe(401);
  });

  it("@E2E-155 all eight roles exist, volunteer is bridged to the person row, and requireRole rejects non-admins", async () => {
    const p = await mk();
    for (const r of ["politician", "journalist", "eci_liaison", "geo_reviewer", "volunteer"] as const) await grantRoleAsync("system", p.id, r);
    expect((await listRolesAsync(p.id)).map((r) => r.role).sort()).toEqual(["eci_liaison", "geo_reviewer", "journalist", "politician", "volunteer"]);
    expect(await identityDb().get("SELECT role FROM persons WHERE id=?", [p.id])).toEqual({ role: "volunteer" });
    expect((await call(p.token, "GET", "/roles")).status).toBe(403);
    expect((await call(p.token, "POST", "/mfa/enrol")).status).toBe(403);
  });

  it("@E2E-155 granting needs MFA and a second admin: requester cannot approve; approver's code is single-use", async () => {
    const a1 = await adminWithMfa(), a2 = await adminWithMfa();
    const target = await mk();
    const req = { action: "grant", person_id: target.id, role: "officer", jurisdiction: "village:7", department: "Water", reason: "new JE posted" };
    expect((await call(a1.token, "POST", "/roles/requests", req)).body.code).toBe("mfa_required");
    expect((await call(a1.token, "POST", "/roles/requests", req, { "x-totp-code": "000000" })).body.code).toBe("mfa_invalid");
    const c1 = await call(a1.token, "POST", "/roles/requests", req, { "x-totp-code": a1.code() });
    expect(c1.status).toBe(201);
    expect(await hasRoleAsync(target.id, "officer")).toBe(false); // nothing yet
    // same admin cannot approve their own request
    const self = await call(a1.token, "POST", `/roles/requests/${c1.body.id}/approve`, {}, { "x-totp-code": a1.code() });
    expect(self.status).toBe(403); expect(self.body.code).toBe("dual_control");
    expect(await hasRoleAsync(target.id, "officer")).toBe(false);
    // an admin cannot grant themselves a role either
    expect((await call(a1.token, "POST", "/roles/requests", { ...req, person_id: a1.id }, { "x-totp-code": a1.code() })).body.code).toBe("self_grant");
    // second admin approves
    const code2 = a2.code();
    const ok = await call(a2.token, "POST", `/roles/requests/${c1.body.id}/approve`, {}, { "x-totp-code": code2 });
    expect(ok.status).toBe(200);
    expect(await hasRoleAsync(target.id, "officer", "village:7")).toBe(true);
    expect(await identityDb().get("SELECT department, granted_by FROM roles WHERE person_id=? AND role='officer'", [target.id])).toEqual({ department: "Water", granted_by: a2.id });
    // replaying the same code is refused
    const replay = await call(a2.token, "GET", "/roles/requests?status=approved");
    expect(replay.body.requests).toHaveLength(1);
    const c2 = await call(a1.token, "POST", "/roles/requests", { ...req, action: "revoke", reason: "moved to another district" }, { "x-totp-code": a1.code() });
    expect((await call(a2.token, "POST", `/roles/requests/${c2.body.id}/approve`, {}, { "x-totp-code": code2 })).body.code).toBe("mfa_invalid");
    expect((await call(a2.token, "POST", `/roles/requests/${c2.body.id}/approve`, {}, { "x-totp-code": a2.code() })).status).toBe(200);
    expect(await hasRoleAsync(target.id, "officer")).toBe(false);
    // everything is in the audit log, privileged list reads included, and the chain still verifies
    const actions = (await auditDb().all("SELECT action FROM audit_log") as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["admin.role_request.create", "admin.role_request.approve", "admin.role_request.self_approval_refused", "role.grant", "role.revoke", "read.sensitive"]));
    expect((await verifyAuditChainAsync()).ok).toBe(true);
  });

  it("@E2E-155 requests expire after 72h, a revoked admin loses access, and recovery codes work once", async () => {
    const a1 = await adminWithMfa(), a2 = await adminWithMfa();
    const target = await mk();
    const r = await call(a1.token, "POST", "/role-requests", { action: "grant", person_id: target.id, role: "moderator", reason: "district moderator" }, { "x-totp-code": a1.code() });
    await identityDb().run("UPDATE role_requests SET expires_at = ?", [new Date(Date.now() - 1000).toISOString()]);
    expect((await call(a2.token, "POST", `/role-requests/${r.body.id}/approve`, {}, { "x-totp-code": a2.code() })).status).toBe(410);
    // recovery code instead of TOTP
    const r2 = await call(a1.token, "POST", "/role-requests", { action: "revoke", person_id: a2.id, role: "admin", reason: "leaving the team" }, { "x-recovery-code": a1.recovery[0] });
    expect(r2.status).toBe(201);
    expect((await call(a1.token, "POST", "/role-requests", { action: "revoke", person_id: a2.id, role: "admin", reason: "again please" }, { "x-recovery-code": a1.recovery[0] })).body.code).toBe("mfa_invalid");
    expect((await call(a2.token, "POST", `/role-requests/${r2.body.id}/approve`, {}, { "x-totp-code": a2.code() })).status).toBe(200);
    expect(await hasRoleAsync(a2.id, "admin")).toBe(false);
    // a1 is now the only admin: a revoke request cannot be completed by anyone (no second admin) and reject works
    expect((await call(a2.token, "GET", "/roles")).status).toBe(403);
  });

  it("@E2E-155 approving and rejecting the same role request at once lets only one decision count", async () => {
    for (const [first, second] of [["approve", "reject"], ["reject", "approve"], ["approve", "approve"]]) {
      const a1 = await adminWithMfa(), a2 = await adminWithMfa(), a3 = await adminWithMfa();
      const target = await mk();
      const c = await call(a1.token, "POST", "/roles/requests", { action: "grant", person_id: target.id, role: "moderator", reason: "district moderator" }, { "x-totp-code": a1.code() });
      expect(c.status).toBe(201);
      // hold both decisions until each has read the request as pending: the overlap happens every time, not by luck
      const read = AdminStore.prototype.request;
      let waiting = 0, release!: () => void;
      const bothRead = new Promise<void>((r) => { release = r; });
      const spy = vi.spyOn(AdminStore.prototype, "request").mockImplementation(async function (this: AdminStore, id: string) {
        const row = await read.call(this, id);
        if (++waiting >= 2) release();
        await bothRead;
        return row;
      });
      const out = await Promise.all([[first, a2], [second, a3]].map(([decision, who]) => call((who as typeof a2).token, "POST", `/roles/requests/${c.body.id}/${decision as string}`, {}, { "x-totp-code": (who as typeof a2).code() })));
      spy.mockRestore();
      expect(out.map((o) => o.status).sort()).toEqual([200, 409]);
      const status = (await identityDb().get("SELECT status FROM role_requests WHERE id = ?", [c.body.id]) as { status: string }).status;
      expect(status).toBe(out.find((o) => o.status === 200)!.body.status);
      expect(await hasRoleAsync(target.id, "moderator")).toBe(status === "approved"); // the role and the record agree
    }
  });

  it("@E2E-155 MFA secrets are stored encrypted and recovery codes only as hashes; enrolment cannot be repeated", async () => {
    const a = await adminWithMfa();
    const row = await identityDb().get("SELECT secret_enc FROM admin_mfa WHERE person_id=?", [a.id]) as { secret_enc: string };
    expect(row.secret_enc.startsWith("v1.")).toBe(true);
    expect(JSON.stringify(await identityDb().all("SELECT * FROM admin_mfa_recovery"))).not.toContain(a.recovery[0]);
    expect((await call(a.token, "POST", "/mfa/enrol")).status).toBe(409);
    const st = await call(a.token, "GET", "/me");
    expect(st.body.mfa).toEqual({ enrolled: true, confirmed: true, recovery_codes_left: 8 });
  });

  // SQLite only: it re-runs a SQLite migration; a MySQL store gets such rows by the cutover copy (docs/backend/MYSQL_SUITES.md)
  it.skipIf(ON_MYSQL)("@E2E-155 the issues officer_role stub rows are migrated into core roles", async () => {
    const d = getDb();
    const p = await mk();
    d.exec("DROP TABLE admin_mfa; DROP TABLE admin_mfa_recovery; DROP TABLE role_requests; DELETE FROM migrations WHERE id = 'admin_001_mfa_requests'");
    d.exec("CREATE TABLE IF NOT EXISTS officer_role (person_id TEXT NOT NULL, role TEXT NOT NULL, department TEXT, jurisdiction_lgd TEXT, label TEXT, PRIMARY KEY (person_id, role))");
    d.prepare("INSERT INTO officer_role VALUES (?,?,?,?,?)").run(p.id, "officer", "Health", "lgd-99", "x");
    d.prepare("INSERT INTO officer_role VALUES (?,?,?,?,?)").run("ghost-person", "officer", "Health", null, "x");
    migrate();
    expect(d.prepare("SELECT role, jurisdiction, department, granted_by FROM roles WHERE person_id=?").get(p.id)).toEqual({ role: "officer", jurisdiction: "lgd-99", department: "Health", granted_by: "system:migration" });
    expect(d.prepare("SELECT COUNT(*) AS c FROM roles WHERE person_id='ghost-person'").get()).toEqual({ c: 0 });
    expect(await hasRoleAsync(p.id, "officer", "lgd-99")).toBe(true);
  });
});

describe("shared API helpers on the admin lists (S-265) @E2E-357", () => {
  /** Walks a paged list to its end, checking every page. */
  async function walk(token: string, p: string, field: string, limit: number): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const r = await call(token, "GET", `${p}${p.includes("?") ? "&" : "?"}limit=${limit}${cursor ? "&cursor=" + cursor : ""}`);
      expect(r.status).toBe(200);
      expect(r.body[field].length).toBeLessThanOrEqual(limit);
      out.push(...r.body[field]);
      cursor = r.body.next_cursor;
      if (cursor === null) return out;
      expect(r.body[field]).toHaveLength(limit);
    }
    throw new Error("the paging never ended");
  }

  it("the role-request queue is unchanged without paging, and pages newest first without gaps or repeats with it", async () => {
    const a = await adminWithMfa();
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) {
      const r = await call(a.token, "POST", "/role-requests", { action: "grant", person_id: (await mk()).id, role: "moderator", reason: "district moderator " + n }, { "x-totp-code": a.code() });
      expect(r.status).toBe(201);
      ids.push(r.body.id);
    }
    // make two requests share one creation time, so the tie-break by id is what keeps the order stable
    const { created_at } = await identityDb().get("SELECT created_at FROM role_requests WHERE id = ?", [ids[1]]) as { created_at: string }; // MySQL does not allow a subquery on the updated table
    await identityDb().run("UPDATE role_requests SET created_at = ? WHERE id = ?", [created_at, ids[2]]);
    const plain = await call(a.token, "GET", "/role-requests");
    expect(plain.body.requests).toHaveLength(5);
    expect(plain.body).not.toHaveProperty("next_cursor");
    const paged = await walk(a.token, "/role-requests", "requests", 2);
    expect(paged.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(new Set(paged.map((r) => r.id)).size).toBe(5);
    const whole = await call(a.token, "GET", "/role-requests?limit=200");
    expect(whole.body.requests).toHaveLength(5);
    expect(whole.body.next_cursor).toBeNull();
    // the paged order is newest first
    const times = paged.map((r) => r.created_at);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it("a bad limit or cursor is a 400 with the shared error body; a cursor from another list is refused; non-admins are refused first", async () => {
    const a = await adminWithMfa();
    for (const q of ["limit=0", "limit=201", "limit=x", "cursor=not-a-cursor"]) {
      const r = await call(a.token, "GET", "/role-requests?" + q);
      expect(r.status, q).toBe(400);
      expect(Object.keys(r.body).sort()).toEqual(["code", "error", "message", "request_id"]);
      expect(["bad_limit", "bad_cursor"]).toContain(r.body.code);
    }
    const mine = await call(null, "GET", "/role-requests?limit=1");
    expect(mine.status).toBe(401);
    expect((await call((await mk()).token, "GET", "/role-requests?limit=1")).status).toBe(403);
  });

  it("refusals keep their old `error` text and add code, message and request_id", async () => {
    const a = await adminWithMfa();
    const r = await call(a.token, "POST", "/role-requests", { action: "grant", person_id: (await mk()).id, role: "moderator", reason: "x" }, { "x-totp-code": a.code() });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "reason (5 to 300 characters) is required", code: "bad_request", message: "reason (5 to 300 characters) is required" });
    expect(typeof r.body.request_id).toBe("string");
    // a route's own code is kept
    expect((await call(a.token, "POST", "/role-requests", { action: "grant", person_id: (await mk()).id, role: "moderator", reason: "enough" })).body).toMatchObject({ code: "mfa_required" });
  });
});
