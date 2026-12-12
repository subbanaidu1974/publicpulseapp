import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { productionProblems } from "../../../server/civic/guards";
import { BREVO_FREE_DAILY_LIMIT, BREVO_SEND_URL, BrevoMailProvider, brevoMailConfigFromEnv, type BrevoMailConfig } from "../../../server/civic/providers/mailbrevo";
import { installProvidersFromEnv } from "../../../server/civic/providers/install";
import { getMail, isDevMailProvider, setMailProvider } from "../../../server/civic/providers/mail";
import { ProviderError, setProviderLogger, type FetchLike } from "../../../server/civic/providers/util";

const RCPT = "resident.secret@example.test";
const CODE = "Your code is 482913-ZQ";
const KEY = "xkeysib-test-secret";

interface Call { url: string; method: string; headers: Record<string, string>; body: string }
let calls: Call[];
let status: number;
let logs: string[];
let savedEnv: string | undefined;
const fake: FetchLike = async (url, init) => { calls.push({ url, method: init.method, headers: init.headers, body: init.body }); return { status, text: async () => "{}" }; };
const mk = (o: Partial<BrevoMailConfig> = {}) => new BrevoMailProvider({ apiKey: KEY, senderEmail: "noreply@example.test", fetchImpl: fake, ...o });
const msg = (k?: string) => ({ to: RCPT, subject: "Confirm", text: CODE, ...(k ? { idempotencyKey: k } : {}) });

beforeEach(() => { calls = []; status = 201; logs = []; savedEnv = process.env.NODE_ENV; setProviderLogger((l) => logs.push(l)); });
afterEach(() => {
  setProviderLogger(null); setMailProvider(null);
  if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
});

describe("BrevoMailProvider", () => {
  it("posts Brevo's body shape with the api-key header to the Brevo endpoint", async () => {
    await mk({ senderName: "People Pulse" }).send(msg("k1"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(BREVO_SEND_URL);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers["api-key"]).toBe(KEY);
    expect(JSON.parse(calls[0].body)).toEqual({ sender: { name: "People Pulse", email: "noreply@example.test" }, to: [{ email: RCPT }], subject: "Confirm", textContent: CODE });
  });

  it("dedupes by idempotency key, including concurrent calls; a failed send is not remembered", async () => {
    const p = mk();
    await Promise.all([p.send(msg("dup")), p.send(msg("dup"))]);
    await p.send(msg("dup"));
    expect(calls).toHaveLength(1);
    status = 500;
    await expect(p.send(msg("again"))).rejects.toBeInstanceOf(ProviderError);
    status = 201;
    await p.send(msg("again"));
    expect(calls).toHaveLength(3);
  });

  it("4xx and 5xx throw a ProviderError after one attempt (no retry)", async () => {
    status = 400;
    await expect(mk().send(msg("a"))).rejects.toMatchObject({ kind: "http", status: 400, retryable: false });
    status = 503;
    await expect(mk().send(msg("b"))).rejects.toMatchObject({ kind: "http", status: 503 });
    expect(calls).toHaveLength(2);
  });

  it("stops at the daily limit (default 300), reports zero capacity, and starts again the next UTC day", async () => {
    let now = Date.UTC(2026, 11, 11, 10, 0, 0);
    const p = mk({ dailyLimit: 3, now: () => now });
    expect(p.capacityRemaining()).toBe(3);
    for (let i = 0; i < 3; i++) await p.send(msg(`m${i}`));
    expect(p.capacityRemaining()).toBe(0);
    await expect(p.send(msg("over"))).rejects.toMatchObject({ kind: "http", status: 429 });
    expect(calls).toHaveLength(3); // the over-limit message never reached Brevo
    now = Date.UTC(2026, 11, 12, 0, 0, 1);
    expect(p.capacityRemaining()).toBe(3);
    await p.send(msg("next-day"));
    expect(calls).toHaveLength(4);
    expect(new BrevoMailProvider({ apiKey: "k", senderEmail: "a@b.test" }).capacityRemaining()).toBe(BREVO_FREE_DAILY_LIMIT);
    expect(BREVO_FREE_DAILY_LIMIT).toBe(300);
  });

  it("concurrent sends cannot overshoot the limit, and a failed send gives its slot back", async () => {
    const p = mk({ dailyLimit: 2 });
    const r = await Promise.allSettled([p.send(msg("c1")), p.send(msg("c2")), p.send(msg("c3"))]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    expect(calls).toHaveLength(2);
    const q = mk({ dailyLimit: 1 });
    status = 500;
    await expect(q.send(msg("f1"))).rejects.toBeInstanceOf(ProviderError);
    expect(q.capacityRemaining()).toBe(1);
  });

  it("times out after the configured deadline", async () => {
    const hang: FetchLike = (_u, init) => new Promise((_r, rej) => { init.signal.addEventListener("abort", () => rej(new Error("aborted"))); });
    await expect(mk({ fetchImpl: hang, timeoutMs: 100 }).send(msg("t"))).rejects.toMatchObject({ kind: "timeout" });
  });

  it("never puts the recipient, the body or the API key into errors or log output", async () => {
    const errs: string[] = [];
    const down = mk({ fetchImpl: async () => { throw new Error(`connect failed for ${RCPT} ${CODE} ${KEY}`); } });
    try { await down.send(msg("net")); } catch (e) { errs.push(String((e as Error).message) + JSON.stringify(e)); }
    status = 400;
    try { await mk().send(msg("bad")); } catch (e) { errs.push(String((e as Error).message) + JSON.stringify(e)); }
    expect(errs).toHaveLength(2);
    expect(logs.length).toBeGreaterThan(0);
    const all = errs.join("\n") + "\n" + logs.join("\n");
    for (const secret of [RCPT, "resident.secret", "482913", CODE, KEY]) expect(all).not.toContain(secret);
  });

  it("requires a key and a sender, and an https URL in production", () => {
    expect(() => mk({ apiKey: "" })).toThrow(/CIVIC_BREVO_API_KEY/);
    expect(() => mk({ senderEmail: "" })).toThrow(/CIVIC_BREVO_SENDER_EMAIL/);
    process.env.NODE_ENV = "production";
    expect(() => mk({ url: "http://127.0.0.1:9/x" })).toThrow(/https/);
    expect(() => mk()).not.toThrow();
  });

  it("builds config from the environment", () => {
    expect(brevoMailConfigFromEnv({ CIVIC_BREVO_API_KEY: "k", CIVIC_BREVO_SENDER_EMAIL: "a@b.test", CIVIC_BREVO_SENDER_NAME: "PP", CIVIC_BREVO_DAILY_LIMIT: "50", CIVIC_BREVO_TIMEOUT_MS: "900" }))
      .toMatchObject({ apiKey: "k", senderEmail: "a@b.test", senderName: "PP", dailyLimit: 50, timeoutMs: 900 });
    expect(brevoMailConfigFromEnv({}).dailyLimit).toBeUndefined();
  });
});

describe("installProvidersFromEnv for Brevo", () => {
  it("installs Brevo only when CIVIC_BREVO_API_KEY is set, and wins over the generic adapter", () => {
    installProvidersFromEnv({});
    expect(isDevMailProvider()).toBe(true);
    installProvidersFromEnv({ CIVIC_BREVO_API_KEY: "k", CIVIC_BREVO_SENDER_EMAIL: "a@b.test", CIVIC_MAIL_URL: "http://127.0.0.1:9/x", CIVIC_MAIL_AUTH_VALUE: "k" });
    expect(isDevMailProvider()).toBe(false);
    expect(getMail().name).toBe("brevo");
  });
  it("does not replace a mail provider something else installed", () => {
    const other = { name: "vendor", send: async () => undefined };
    setMailProvider(other);
    installProvidersFromEnv({ CIVIC_BREVO_API_KEY: "k", CIVIC_BREVO_SENDER_EMAIL: "a@b.test" });
    expect(getMail()).toBe(other);
  });
  it("production problems flag a key without a sender", () => {
    process.env.NODE_ENV = "production";
    const keep = { k: process.env.CIVIC_BREVO_API_KEY, s: process.env.CIVIC_BREVO_SENDER_EMAIL };
    process.env.CIVIC_BREVO_API_KEY = "k"; delete process.env.CIVIC_BREVO_SENDER_EMAIL;
    try { expect(productionProblems().join(" | ")).toMatch(/CIVIC_BREVO_SENDER_EMAIL is missing/); }
    finally { for (const [n, v] of [["CIVIC_BREVO_API_KEY", keep.k], ["CIVIC_BREVO_SENDER_EMAIL", keep.s]] as const) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
  });
});
