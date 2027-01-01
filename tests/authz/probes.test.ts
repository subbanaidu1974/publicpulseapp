/**
 * Behaviour against labels (S-263): the table is only worth something if the running app refuses what the label says it refuses. Every entry is
 * probed over HTTP on the whole application; a route that needs a real item to get as far as its role check gets one (./world.ts).
 */
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHZ, parseLabel, type ParsedLabel } from "../../server/authz/table";
import { ROLE_NAMES, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import type { RoleName } from "../../server/civic/core";
import { mkAdmin, mkPerson } from "../civic/notify/helpers";
import { concrete, listen, send, setProbeEnv, type Answer } from "./probe";
import { buildWorld, holder, inputsFor, type World } from "./world";

const ENV = ["CIVIC_E2E_SEED", "CIVIC_DEMO_PERSONAS", "ASSISTED_ENABLED", "ASSISTED_SUNSET_DATE", "CIVIC_IVR_WEBHOOK_SECRET", "CIVIC_TOTP_WINDOW", "MEDIA_UPLOADS_ENABLED", "MEDIA_VIDEO_SERVING", "VAULT_ENABLED"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let base = "", server: Server, world: World;
beforeAll(async () => {
  setProbeEnv(); resetDbForTests(); migrate();
  ({ base, server } = await listen());
  world = await buildWorld(base);
}, 60_000);
afterAll(() => { server?.close(); for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const entries = (want: (l: ParsedLabel) => boolean) => [...AUTHZ].map(([key, rule]) => ({ key, rule, label: parseLabel(rule.auth) })).filter((e) => want(e.label));

async function probe(key: string, token?: string): Promise<Answer> {
  const [method, path] = key.split(" ");
  const i = inputsFor(key, world);
  return send(base, method, concrete(path, i.params), { token, body: i.body, headers: token ? await i.headers?.() : undefined });
}

/** Runs every probe and returns the ones that did not answer as expected, so one run shows them all. */
async function failures(list: ReturnType<typeof entries>, run: (e: (typeof list)[number]) => Promise<string | null>): Promise<string[]> {
  const bad: string[] = [];
  for (const e of list) { const why = await run(e); if (why) bad.push(`${e.key} [${e.rule.auth}] ${why}`); }
  return bad;
}
const said = (a: Answer) => `answered ${a.status} ${a.text.slice(0, 160)}`;
const roleRefusal = (a: Answer) => a.status === 403 && (a.json.code === "role_required" || /role required|only enrolled volunteers/.test(String(a.json.error)));
const secondFactorRefusal = (a: Answer) => a.status === 403 && String(a.json.code).startsWith("mfa_");

describe("who is refused (S-263) @E2E-362", () => {
  it("a request with no session is refused with 401 on every route that is not public or a webhook", async () => {
    const list = entries((l) => l.kind !== "public" && l.kind !== "webhook");
    expect(list.length).toBeGreaterThan(200);
    expect(await failures(list, async (e) => { const a = await probe(e.key); return a.status === 401 ? null : said(a); })).toEqual([]);
  }, 60_000);

  it("a signed-in person with no role gets 403 on every role and admin route", async () => {
    const list = entries((l) => l.kind === "role" || l.kind === "admin" || l.kind === "admin+mfa");
    expect(list.length).toBeGreaterThan(120);
    expect(await failures(list, async (e) => { const a = await probe(e.key, (await holder()).token); return a.status === 403 ? null : said(a); })).toEqual([]);
  }, 60_000);

  it("a person holding every role the label does NOT name is refused too", async () => {
    const list = entries((l) => l.kind === "role" || l.kind === "admin" || l.kind === "admin+mfa");
    expect(await failures(list, async (e) => {
      const others = (ROLE_NAMES as readonly RoleName[]).filter((r) => !e.label.roles.includes(r));
      const a = await probe(e.key, (await holder(...others)).token);
      return a.status === 403 ? null : said(a);
    })).toEqual([]);
  }, 120_000);

  it("an officer-only view behind a public route still refuses people without the role", async () => {
    const path = "/api/v1/civic/issues/metrics?level=officer&unit=DEMO-V-KLR";
    expect((await send(base, "GET", path)).status).toBe(401);
    expect((await send(base, "GET", path, { token: (await holder()).token })).status).toBe(403);
  });
});

describe("second factor (S-263) @E2E-363", () => {
  it("an admin without a second factor, or without a current code, is refused on every admin+mfa route", async () => {
    const list = entries((l) => l.kind === "admin+mfa");
    expect(list.length).toBeGreaterThan(20);
    expect(await failures(list, async (e) => {
      const fresh = await mkPerson(); await grantRoleAsync("system", fresh.id, "admin");
      const a = await probe(e.key, fresh.token);
      if (!(a.status === 403 && a.json.code === "mfa_enrol_required")) return "not enrolled: " + said(a);
      const b = await probe(e.key, (await mkAdmin()).token);
      return b.status === 403 && b.json.code === "mfa_required" ? null : "enrolled, no code: " + said(b);
    })).toEqual([]);
  }, 60_000);

  it("a route labelled admin (without +mfa) does not ask for a code, so the label says what really happens", async () => {
    const list = entries((l) => l.kind === "admin").filter((e) => !/\/admin\/mfa\/(confirm|verify)$/.test(e.key)); // these two check a code by their nature
    expect(await failures(list, async (e) => {
      const fresh = await mkPerson(); await grantRoleAsync("system", fresh.id, "admin");
      const a = await probe(e.key, fresh.token);
      return a.status === 401 || roleRefusal(a) || secondFactorRefusal(a) ? said(a) : null;
    })).toEqual([]);
  }, 60_000);
});

describe("who is let in (S-263) @E2E-364", () => {
  it("a public route never asks for a session or a role", async () => {
    const list = entries((l) => l.kind === "public");
    expect(await failures(list, async (e) => { const a = await probe(e.key); return a.status === 401 || a.json.error === "authentication required" || roleRefusal(a) ? said(a) : null; })).toEqual([]);
  }, 60_000);

  it("a member route accepts any session: no 401 for lack of one and no role refusal", async () => {
    const list = entries((l) => l.kind === "member");
    expect(await failures(list, async (e) => {
      const a = await probe(e.key, (await holder()).token); // a new person each time: some of these routes end the session or delete the account
      return a.json.error === "authentication required" || roleRefusal(a) ? said(a) : null;
    })).toEqual([]);
  }, 60_000);

  it("each role a label names gets past the role check", async () => {
    const list = entries((l) => l.kind === "role");
    expect(await failures(list, async (e) => {
      for (const role of e.label.roles as RoleName[]) {
        const a = await probe(e.key, (await holder(role)).token);
        if (a.status === 401) return `${role}: ${said(a)}`;
        if (roleRefusal(a)) return `${role}: ${said(a)}`;
      }
      return null;
    })).toEqual([]);
  }, 120_000);
});

describe("webhooks (S-263) @E2E-365", () => {
  it("with a secret configured, an unsigned or wrongly signed call is refused", async () => {
    const list = entries((l) => l.kind === "webhook");
    expect(list).toHaveLength(4);
    expect(await failures(list, async (e) => {
      const [method, path] = e.key.split(" ");
      for (const headers of [{}, { "x-civic-timestamp": String(Date.now()), "x-civic-signature": "0".repeat(64) }]) {
        const a = await send(base, method, path, { headers });
        const refused = a.status === 401 || (path.endsWith("/sms-receipt") && a.status === 503 && a.json.error === "sms_provider_not_installed");
        if (!refused) return said(a);
      }
      return null;
    })).toEqual([]);
  });
});
