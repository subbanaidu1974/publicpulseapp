import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { getKeys, migrate, resetDbForTests, smsOutbox } from "../../server/civic/core";
import { identityRouter } from "../../server/civic/identity/routes";
import { assertPilotLimits, pilotVerdict } from "../../server/civic/identity/pilot";
import { assertProductionSafe } from "../../server/civic/guards";

let server: Server;
let base = "";
let dir = "";
const INVITED = "+919876540001";      // invited, pilot mandal
const OTHER = "+919876540002";        // invited, but in a mandal that is not in the pilot
const NOBODY = "+919876540003";       // no invitation
const EMAIL = "invited.person@example.org";
const KEYS = ["PILOT_LIMITS_ENABLED", "PILOT_MANDALS", "PILOT_INVITES_FILE", "CIVIC_EXPOSE_DEV_OTP"];
const keep: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of KEYS) keep[k] = process.env[k];
  const app = express();
  app.use("/api/v1/civic/identity", identityRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/civic/identity`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-pilot-"));
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });
beforeEach(() => { process.env.CIVIC_EXPOSE_DEV_OTP = "1"; delete process.env.PILOT_LIMITS_ENABLED; delete process.env.PILOT_MANDALS; delete process.env.PILOT_INVITES_FILE; resetDbForTests(); migrate(); smsOutbox.length = 0; });
afterEach(() => { delete process.env.PILOT_LIMITS_ENABLED; delete process.env.PILOT_MANDALS; delete process.env.PILOT_INVITES_FILE; });

async function call(p: string, body: unknown) {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, any> };
}
/** SYNTHETIC invitation file: keyed hashes of the made-up numbers above, with a mandal each. */
function writeInvites(): string {
  const f = path.join(dir, `invites-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(f, ["# SYNTHETIC test invitations", `${getKeys().hmac("phone", INVITED)} Mandal-A`, `${getKeys().hmac("phone", OTHER)} Mandal-Z`, `${getKeys().hmac("phone", "email:" + EMAIL)} mandal-a`, ""].join("\n"));
  return f;
}
const switchOn = (mandals = "Mandal-A, Mandal-B") => { process.env.PILOT_LIMITS_ENABLED = "1"; process.env.PILOT_MANDALS = mandals; process.env.PILOT_INVITES_FILE = writeInvites(); };

describe("pilot limits (S-308)", () => {
  it("@E2E-597 with the switch off nothing changes: anyone signs up, no settings are needed", async () => {
    expect(pilotVerdict({ phone: NOBODY })).toEqual({ allowed: true });
    expect(() => assertPilotLimits()).not.toThrow();
    process.env.PILOT_MANDALS = "a,b,c,d,e"; // ignored while the switch is off
    expect(() => assertPilotLimits()).not.toThrow();
    const rq = await call("/signup/request", { phone: NOBODY });
    expect(rq.status).toBe(200);
    const v = await call("/signup/verify", { phone: NOBODY, otp: rq.json.dev_otp, pin: "4821" });
    expect(v.status).toBe(201);
  });

  it("@E2E-598 an invited resident in a named mandal signs up, by phone and by e-mail", async () => {
    switchOn();
    expect(pilotVerdict({ phone: INVITED })).toEqual({ allowed: true });
    const rq = await call("/signup/request", { phone: INVITED });
    expect(rq.status).toBe(200);
    const v = await call("/signup/verify", { phone: INVITED, otp: rq.json.dev_otp, pin: "4821" });
    expect(v.status).toBe(201);
    const er = await call("/signup/email/request", { email: EMAIL });
    expect(er.status).toBe(200);
  });

  it("@E2E-599 a setting naming more than 3 mandals, or no invitation file, is refused at start (also through the production guard)", () => {
    process.env.PILOT_LIMITS_ENABLED = "1";
    process.env.PILOT_INVITES_FILE = writeInvites();
    process.env.PILOT_MANDALS = "a,b,c";
    expect(() => assertPilotLimits()).not.toThrow();
    process.env.PILOT_MANDALS = "a,b,c,d";
    expect(() => assertPilotLimits()).toThrow(/at most 3/);
    expect(() => assertProductionSafe()).toThrow(/at most 3/);
    process.env.PILOT_MANDALS = "A, a, b"; // the same mandal twice counts once
    expect(() => assertPilotLimits()).not.toThrow();
    process.env.PILOT_MANDALS = "";
    expect(() => assertPilotLimits()).toThrow(/names no mandal/);
    process.env.PILOT_MANDALS = "a";
    process.env.PILOT_INVITES_FILE = path.join(dir, "missing.txt");
    expect(() => assertPilotLimits()).toThrow(/does not exist/);
    delete process.env.PILOT_INVITES_FILE;
    expect(() => assertPilotLimits()).toThrow(/PILOT_INVITES_FILE/);
  });

  it("@E2E-600 a resident in another mandal, and one with no invitation, are refused with a plain notice in English and Telugu; no code is sent", async () => {
    switchOn();
    for (const [phone, reason] of [[OTHER, "other_mandal"], [NOBODY, "no_invitation"]] as const) {
      const rq = await call("/signup/request", { phone });
      expect(rq.status).toBe(403);
      expect(rq.json.code).toBe("pilot_closed");
      expect(rq.json.reason).toBe(reason);
      expect(rq.json.notice_en).toMatch(/closed pilot/);
      expect(rq.json.notice_te).toMatch(/[ఀ-౿]/);
      expect(JSON.stringify(rq.json)).not.toContain(phone);
    }
    const er = await call("/signup/email/request", { email: "uninvited@example.org" });
    expect(er.status).toBe(403);
    expect(er.json.code).toBe("pilot_closed");
    expect(smsOutbox.length).toBe(0);
   
    process.env.PILOT_INVITES_FILE = path.join(dir, "unreadable-dir");
    fs.mkdirSync(process.env.PILOT_INVITES_FILE, { recursive: true });
    expect(pilotVerdict({ phone: INVITED })).toMatchObject({ allowed: false });
  });
});
