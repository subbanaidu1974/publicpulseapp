/** S-182: the invitation-file tool. Every number and address here is SYNTHETIC. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { migrate, resetDbForTests, smsOutbox } from "../../server/civic/core";
import { identityRouter } from "../../server/civic/identity/routes";
import { pilotVerdict } from "../../server/civic/identity/pilot";
import { main } from "../../scripts/pilot-invites";

const KEYS = ["PILOT_LIMITS_ENABLED", "PILOT_MANDALS", "PILOT_INVITES_FILE", "CIVIC_EXPOSE_DEV_OTP"];
const keep: Record<string, string | undefined> = {};
let server: Server, base = "", dir = "";
const log: string[] = [];
const run = (args: string[], env: NodeJS.ProcessEnv = {}) => { log.length = 0; return main(args, env, (s) => log.push(s)); };
const file = (name: string, text?: string) => { const f = path.join(dir, name); if (text !== undefined) fs.writeFileSync(f, text); return f; };

beforeAll(async () => {
  for (const k of KEYS) keep[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  process.env.CIVIC_EXPOSE_DEV_OTP = "1";
  resetDbForTests(); migrate(); smsOutbox.length = 0;
  const app = express();
  app.use("/id", identityRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/id`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-invites-"));
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });

describe("pilot invitation file tool (S-182)", () => {
  it("writes hashes only, and the server admits exactly the people listed", async () => {
    const list = file("list.csv", "﻿contact,mandal\r\n98765 40011,mandal-a\r\n+919876540011,Mandal-A\r\n# note\r\n\"Invited.Person+x@gmail.com\",Mandal-B\r\n");
    const out = file("invites.txt");
    expect(await run(["--in", list, "--out", out, "--mandals", "Mandal-A,Mandal-B", "--allow-dev-key"])).toBe(0);
    const written = fs.readFileSync(out, "utf8");
    expect(written).not.toMatch(/9876540011|gmail|invited/i);
    expect(written.split("\n").filter((l) => /^[0-9a-f]{64} Mandal-[AB]$/.test(l))).toHaveLength(2);
    expect(log.join("\n")).not.toMatch(/9876540011|gmail/i);
    expect(log.join("\n")).toContain("repeated lines ignored: 1");

    const env = { PILOT_LIMITS_ENABLED: "1", PILOT_MANDALS: "Mandal-A,Mandal-B", PILOT_INVITES_FILE: out };
    expect(pilotVerdict({ phone: "+919876540011" }, env)).toEqual({ allowed: true });
    expect(pilotVerdict({ email: "invitedperson@gmail.com" }, env)).toEqual({ allowed: true });
    expect(pilotVerdict({ phone: "+919876540012" }, env)).toEqual({ allowed: false, reason: "no_invitation" });

    Object.assign(process.env, env);
    const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post("/signup/request", { phone: "+919876540011" })).status).toBe(200);
    expect((await post("/signup/request", { phone: "+919876540012" })).status).toBe(403);
  });

  it("writes nothing when a line is wrong, and names lines without repeating the contact", async () => {
    const list = file("bad.csv", "9876540021,Mandal-A\n12345,Mandal-A\n9876540022,Elsewhere\n9876540021,Mandal-B\nsomeone@mailinator.com,Mandal-A\n9876540023\n");
    const out = file("bad-out.txt");
    expect(await run(["--in", list, "--out", out, "--mandals", "Mandal-A,Mandal-B", "--allow-dev-key"])).toBe(1);
    expect(fs.existsSync(out)).toBe(false);
    const text = log.join("\n");
    for (const n of [2, 3, 4, 5, 6]) expect(text).toContain(`line ${n}:`);
    expect(text).not.toMatch(/9876540022|mailinator\.com|9876540023/);
  });

  it("refuses the public development key, more than 3 mandals, files in git, and overwriting", async () => {
    const list = file("ok.csv", "9876540031,A\n");
    expect(await run(["--in", list, "--out", file("o1.txt"), "--mandals", "A"])).toBe(2);
    expect(log.join()).toMatch(/no server key/);
    expect(await run(["--in", list, "--out", file("o2.txt"), "--mandals", "A,B,C,D", "--allow-dev-key"])).toBe(2);
    expect(await run(["--in", list, "--out", path.join(process.cwd(), "invites.txt"), "--mandals", "A", "--allow-dev-key"])).toBe(2);
    expect(log.join()).toMatch(/inside a git working tree/);
    const exists = file("exists.txt", "keep me\n");
    expect(await run(["--in", list, "--out", exists, "--mandals", "A", "--allow-dev-key"])).toBe(2);
    expect(fs.readFileSync(exists, "utf8")).toBe("keep me\n");
    expect(await run(["--in", list, "--out", file("o3.txt")], { PILOT_MANDALS: "A", CIVIC_DEV_MASTER_KEY: "set" })).toBe(0);
  });
});
