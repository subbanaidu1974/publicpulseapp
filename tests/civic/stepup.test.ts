import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAsync, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { STEP_UP_MS, adminRouter } from "../../server/civic/admin/routes";
import { broadcastRouter } from "../../server/civic/broadcast";
import { mkPerson, withCode } from "./notify/helpers";

/** S-277: one authenticator code covers the everyday content actions of one sign-in for 15 minutes; sensitive actions ask every time. */
let server: Server, base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/b", broadcastRouter);
  app.use("/a", adminRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); });
afterEach(() => { vi.useRealTimers(); });

const POLL = {
  title_en: "Water supply in your village",
  intro_en: "Two quick questions.",
  questions: [
    { kind: "single", text_en: "How reliable is your drinking water?", text_te: "మీ తాగునీరు ఎంత నమ్మదగినది?", options: [{ label_en: "Reliable", label_te: "నమ్మదగినది" }, { label_en: "Not reliable" }] },
    { kind: "scale5", text_en: "The village needs a new borewell." },
  ],
};
const post = async (p: string, token: string, code?: string, body: unknown = POLL) => {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token, ...(code ? { "x-totp-code": code } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, code: ((await r.json().catch(() => ({}))) as { code?: string }).code };
};
const admin = async () => { const p = await mkPerson(); await grantRoleAsync("system", p.id, "admin"); return withCode(p); };

describe("the 15-minute authenticator window @E2E-719", () => {
  it("asks for a code first, then lets the same sign-in act without one until 15 minutes have passed", async () => {
    const a = await admin();
    expect(await post("/b/admin", a.token)).toMatchObject({ status: 403, code: "mfa_required" });
    expect(await post("/b/admin", a.token, "000000")).toMatchObject({ status: 403, code: "mfa_invalid" });
    expect(await post("/b/admin", a.token)).toMatchObject({ status: 403, code: "mfa_required" }); // a wrong code opens nothing
    const start = Date.now();
    expect((await post("/b/admin", a.token, a.code())).status).toBe(201);
    expect((await post("/b/admin", a.token)).status).toBe(201);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start + STEP_UP_MS - 1000);
    expect((await post("/b/admin", a.token)).status).toBe(201);
    vi.setSystemTime(start + STEP_UP_MS + 60_000); // using it did not extend it
    expect(await post("/b/admin", a.token)).toMatchObject({ status: 403, code: "mfa_required" });
  });

  it("covers only the sign-in that gave the code, and never a role change", async () => {
    const a = await admin();
    expect((await post("/b/admin", a.token, a.code())).status).toBe(201);
    expect(await post("/b/admin", await createSessionAsync(a.id))).toMatchObject({ status: 403, code: "mfa_required" });
    expect(await post("/a/role-requests", a.token, undefined, {})).toMatchObject({ status: 403, code: "mfa_required" });
  });

  it("does not count requests without a code against the 10 tries", async () => {
    const a = await admin();
    for (let i = 0; i < 12; i++) expect((await post("/b/admin", a.token)).status).toBe(403);
    expect((await post("/b/admin", a.token, a.code())).status).toBe(201);
  });
});
