import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { defaultJobs } from "../../server/civic/jobs";
import { contentDb, setContentDb } from "../../server/media/db";
import { publicUrl, cdnBase } from "../../server/media/delivery";
import { LocalObjectStore } from "../../server/media/objectStore";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { objectStore } from "../../server/media/service";
import { NOT_SET, usageReport } from "../../server/media/usage";
import { buildCsp } from "../../server/security";
import { mkPerson } from "./notify/helpers";

/** Public delivery, cache rules, CSP hosts and the usage report with budget alerts (S-261). */
let server: Server;
let origin = "";
let dir = "";
const saved = { ...process.env };

beforeAll(async () => {
  const app = express();
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  app.use((_req, res) => { res.status(404).json({ error: "fell through" }); });
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; });
beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-delivery-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
});
afterEach(async () => {
  (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (/^MEDIA_(PRICE|EGRESS|MONTHLY|STORAGE_BUDGET|BUDGET|PUBLIC)/.test(k)) delete process.env[k];
});

const png = (): Buffer => Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\x1a\n", "latin1"), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(17), Buffer.from([0, 0, 0, 0]), Buffer.from("IEND"), Buffer.alloc(4)]);
async function call(method: string, url: string, token?: string, body?: unknown) {
  const r = await fetch(url.startsWith("http") ? url : origin + "/api/v1/civic/media" + url, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: "Bearer " + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  let json: Record<string, any> = {};
  try { json = JSON.parse(t); } catch { /* bytes */ }
  return { status: r.status, headers: r.headers, json, text: t };
}
async function publishLogo(admin: { token: string }): Promise<string> {
  const file = png();
  const t = (await call("POST", "/uploads", admin.token, { purpose: "source_logo", filename: "l.png", content_type: "image/png", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") })).json;
  expect((await fetch(origin + t.url, { method: "PUT", headers: { "content-type": "image/png" }, body: new Uint8Array(file) })).status).toBe(200);
  expect((await call("POST", `/uploads/${t.upload_id}/complete`, admin.token)).status).toBe(200);
  return t.upload_id;
}
const adminP = async () => { const p = await mkPerson(); await grantRoleAsync("system", p.id, "admin"); return p; };

describe("public delivery and cache rules (S-261) @E2E-398", () => {
  it("a public object has a signed link that works without a session, caches as immutable, and ends with a takedown", async () => {
    const admin = await adminP(), other = await mkPerson();
    const id = await publishLogo(admin);
    const meta = (await call("GET", `/${id}`, other.token)).json;
    expect(meta.url).toMatch(/^\/api\/v1\/civic\/media\/blob\?/);
    const got = await call("GET", origin + meta.url);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    const age = Number(/max-age=(\d+)/.exec(got.headers.get("cache-control") ?? "")![1]);
    expect(got.headers.get("cache-control")).toMatch(/^public, max-age=\d+, immutable$/);
    expect(age).toBeGreaterThan(3500); expect(age).toBeLessThanOrEqual(7200);
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await call("GET", origin + meta.url.replace(/sig=[^&]+/, "sig=abc"))).json.code).toBe("bad_signature");
    expect((await call("GET", origin + meta.url.replace("public%2F", "private%2F"))).json.code).toBe("bad_signature");
    expect((await call("DELETE", `/${id}`, admin.token)).status).toBe(204);
    expect((await call("GET", origin + meta.url)).status).toBe(404); // the link outlives the row for nobody
  });

  it("the link is the same for everyone within the hour (so it caches), changes with the hour, and expires; an upload link is not a download link", async () => {
    const store = objectStore() as LocalObjectStore;
    const key = "public/" + "a".repeat(64) + "-" + "b".repeat(32) + ".png";
    const at = (iso: string) => new Date(iso);
    const u1 = await publicUrl(store, key, "image/png", at("2026-12-05T10:05:00Z"));
    expect(await publicUrl(store, key, "image/png", at("2026-12-05T10:59:59Z"))).toBe(u1);
    expect(await publicUrl(store, key, "image/png", at("2026-12-05T11:00:00Z"))).not.toBe(u1);
    const q = (u: string) => Object.fromEntries(new URL(u, "http://x").searchParams);
    expect(store.verify("GET", q(u1!), at("2026-12-05T11:59:00Z")).ok).toBe(true);
    expect(store.verify("GET", q(u1!), at("2026-12-05T12:00:01Z"))).toEqual({ ok: false, reason: "expired" });
    const old = await store.presignGet(key, { expiresInSeconds: 60, contentType: "image/png", now: at("2026-01-01T00:00:00Z") });
    expect((await call("GET", origin + old.url)).json.code).toBe("link_expired");
    const put = await store.presignPut("quarantine/" + "c".repeat(32), { size: 1, contentType: "image/png", expiresInSeconds: 600 });
    expect((await call("GET", origin + put.url)).json.code).toBe("bad_signature");
    expect((await call("GET", origin + (await store.presignGet("private/" + "c".repeat(32), { expiresInSeconds: 600, contentType: "image/png" })).url)).status).toBe(404);
  });

  it("with MEDIA_PUBLIC_BASE_URL the object is reached at <base>/<key>, and only then does the page policy name that host", async () => {
    const admin = await adminP();
    const id = await publishLogo(admin);
    const key = (await new MediaRepo(await contentDb()).get(id))!.object_key!;
    expect(buildCsp(false)).not.toContain("cdn.example.org");
    for (const bad of ["http://cdn.example.org", "https://user:pw@cdn.example.org", "cdn.example.org", "https://cdn.example.org?x=1"]) { process.env.MEDIA_PUBLIC_BASE_URL = bad; expect(buildCsp(false)).not.toContain("cdn.example.org"); expect(cdnBase() === null || bad.includes("?")).toBe(true); }
    process.env.MEDIA_PUBLIC_BASE_URL = "https://cdn.example.org/media/";
    expect((await call("GET", `/${id}`, admin.token)).json.url).toBe(`https://cdn.example.org/media/${key}`);
    const csp = buildCsp(false);
    expect(csp).toMatch(/img-src [^;]*https:\/\/cdn\.example\.org(;|$| )/);
    expect(csp).toMatch(/media-src [^;]*https:\/\/cdn\.example\.org(;|$| )/);
    expect(csp).not.toMatch(/(script|connect|frame|default)-src [^;]*cdn\.example\.org/);
  });
});

describe("usage report and budget alerts (S-261) @E2E-398", () => {
  it("counts what is stored per purpose, and shows every cost that needs an input nobody gave as not set", async () => {
    const admin = await adminP();
    await publishLogo(admin);
    const u = await usageReport(new Date("2026-12-05T10:00:00Z"));
    expect(u.totals).toMatchObject({ ready_objects: 1, ready_bytes: png().length, public_bytes: png().length, private_bytes: 0 });
    expect(u.by_purpose.map((p) => p.purpose)).toEqual(["issue_photo", "consultation_audio", "video", "video_poster", "source_logo", "public_photo"]);
    expect(u.by_purpose.find((p) => p.purpose === "source_logo")).toMatchObject({ ready_objects: 1, visibility: "public", cap_bytes: 500 * 1024, cap_is_proposal: false });
    expect(u.by_purpose.find((p) => p.purpose === "video")).toMatchObject({ cap_bytes: 500 * 1024 * 1024, cap_is_proposal: true });
    expect(u.inputs).toEqual({ currency: NOT_SET, storage_price_per_gb_month: NOT_SET, egress_price_per_gb: NOT_SET, egress_gb_per_month: NOT_SET, monthly_budget: NOT_SET, storage_budget_gb: NOT_SET, alert_percent: 80 });
    expect(u.cost).toEqual({ storage_per_month: NOT_SET, egress_per_month: NOT_SET, total_per_month: NOT_SET, partial: false, note: "prices not set" });
    expect(u.alerts).toEqual([]);
  });

  it("works out costs from the inputs given, flags a partial total, and warns then reports over budget", async () => {
    const repo = new MediaRepo(await contentDb());
    const GB = 1024 ** 3;
    await repo.insert({ id: "m".repeat(32), owner_id: "o", purpose: "video", content_type: "video/mp4", size_bytes: 10 * GB, sha256: "a".repeat(64), owner_item: null, created_at: "2026-12-01T00:00:00.000Z", upload_expires_at: "2026-12-01T00:10:00.000Z" });
    await repo.claimPut("m".repeat(32), "2026-12-01T00:01:00.000Z"); await repo.claimScan("m".repeat(32));
    await repo.ready("m".repeat(32), { object_key: "private/x", stored_bytes: 10 * GB, stored_sha256: "a".repeat(64), completed_at: "2026-12-01T00:02:00.000Z", retention_until: null });
    process.env.MEDIA_PRICE_CURRENCY = "INR"; process.env.MEDIA_PRICE_STORAGE_PER_GB_MONTH = "2";
    process.env.MEDIA_STORAGE_BUDGET_GB = "12"; process.env.MEDIA_MONTHLY_BUDGET = "30";
    let u = await usageReport();
    expect(u.cost).toEqual({ storage_per_month: 20, egress_per_month: NOT_SET, total_per_month: 20, partial: true, note: "prices partly set: the total leaves out what is not set" });
    expect(u.alerts.map((a) => [a.kind, a.level])).toEqual([["storage_budget", "warning"]]); // 10 of 12 GB is past 80%, 20 of 30 is not
    process.env.MEDIA_PRICE_EGRESS_PER_GB = "1"; process.env.MEDIA_EGRESS_GB_PER_MONTH = "6";
    u = await usageReport();
    expect(u.cost).toMatchObject({ egress_per_month: 6, total_per_month: 26, partial: false, note: "" });
    expect(u.alerts.map((a) => [a.kind, a.level])).toEqual([["storage_budget", "warning"], ["monthly_budget", "warning"]]);
    process.env.MEDIA_STORAGE_BUDGET_GB = "10"; process.env.MEDIA_MONTHLY_BUDGET = "26"; process.env.MEDIA_BUDGET_ALERT_PERCENT = "99";
    expect((await usageReport()).alerts.map((a) => [a.kind, a.level])).toEqual([["storage_budget", "over"], ["monthly_budget", "over"]]);
    process.env.MEDIA_STORAGE_BUDGET_GB = "nonsense";
    expect((await usageReport()).inputs.storage_budget_gb).toBe(NOT_SET);
  });

  it("only an administrator reads the report over HTTP, and the daily check is a registered job", async () => {
    const admin = await adminP(), me = await mkPerson();
    expect((await call("GET", "/admin/usage")).status).toBe(401);
    expect((await call("GET", "/admin/usage", me.token)).status).toBe(403);
    const ok = await call("GET", "/admin/usage", admin.token);
    expect(ok.status).toBe(200);
    expect(ok.json.cost.total_per_month).toBe(NOT_SET);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const job = defaultJobs().find((j) => j.name === "mediaUsageAlert")!;
    expect(job.intervalMs).toBe(86_400_000);
    expect(await job.run(new Date())).toEqual({ alerts: 0 });
    process.env.MEDIA_UPLOADS_ENABLED = "0";
    expect(await job.run(new Date())).toEqual({ skipped: true });
  });
});
