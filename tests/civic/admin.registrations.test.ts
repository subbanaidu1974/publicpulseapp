import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { randomUUID } from "node:crypto";
import { createSessionAsync, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { adminRouter } from "../../server/civic/admin/routes";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { importGeoAsync, type GeoDataset } from "../../server/civic/geo/service";

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use("/api/v1/civic/admin", adminRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/civic/admin/registrations`;
});
afterAll(() => { server.close(); });

const u = (lgd: string, level: string, en: string, parent: string | null) => ({ lgd, level, en, parent, from: "2020-01-01", to: null });
const GEO: GeoDataset = {
  units: [
    u("S-28", "state", "Andhra Pradesh", null), u("S-36", "state", "Telangana", null),
    u("D-1", "district", "Nellore", "S-28"), u("D-2", "district", "Warangal", "S-36"),
    u("M-1", "mandal", "Kavali", "D-1"), u("V-1", "village", "Alpha", "M-1"), u("V-2", "village", "Beta", "M-1"),
    u("M-2", "mandal", "Hanamkonda", "D-2"), u("V-3", "village", "Gamma", "M-2"),
  ],
  hamlets: [], villageConstituency: [],
};
beforeEach(async () => { resetDbForTests(); migrate(); await importGeoAsync(GEO, { hamletsReviewed: true }); });

async function mk(unit: string | null, daysAgo = 0): Promise<{ id: string; token: string }> {
  const id = randomUUID(), at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  await identityDb().run("INSERT INTO persons (id, created_at, eligible_from, residence_unit, residence_enc) VALUES (?,?,?,?,?)", [id, at, at, unit, unit ? "SECRET-HOME-TEXT" : null]);
  return { id, token: await createSessionAsync(id) };
}
async function get(token: string | null, query = "") {
  const r = await fetch(base + query, { headers: token ? { authorization: "Bearer " + token } : {} });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) as Record<string, any> };
}
async function admin() { const a = await mk(null, 90); await grantRoleAsync("system", a.id, "admin"); return a; }

describe("admin registration statistics", () => {
  it("is for admins only", async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get((await mk("V-1")).token)).status).toBe(403);
  });

  it("counts by area and drills down, without naming anyone", async () => {
    const a = await admin();
    const p = await mk("V-1"); await mk("V-1", 10); await mk("V-2", 40); await mk("V-3"); await mk(null);
    const top = await get(a.token);
    expect(top.status).toBe(200);
    expect(top.body.totals).toEqual({ registered: 6, located: 4, no_location: 2, in_state: 3, last_7_days: 3, last_30_days: 4 });
    expect(top.body.by_state).toEqual({ AP: 3, TG: 1, other: 0 });
    expect(top.body.by_role).toEqual({ admin: 1 });
    expect(top.body.level).toBe("district");
    expect(top.body.areas).toEqual([{ code: "D-1", name_en: "Nellore", name_te: null, count: 3, last_30_days: 2 }]);
    expect(top.body.daily).toHaveLength(30);
    expect((await get(a.token, "?parent=D-1")).body.areas).toMatchObject([{ code: "M-1", count: 3 }]);
    expect((await get(a.token, "?parent=M-1")).body.areas.map((x: any) => [x.name_en, x.count])).toEqual([["Alpha", 2], ["Beta", 1]]);
    expect((await get(a.token, "?state=TG")).body.areas).toMatchObject([{ code: "D-2", count: 1 }]);
    for (const secret of [p.id, a.id, "SECRET-HOME-TEXT"]) expect(top.text).not.toContain(secret);
  });

  it("refuses an unknown state", async () => {
    expect((await get((await admin()).token, "?state=XX")).status).toBe(400);
  });
});
