import express from "express";
import type { AddressInfo } from "node:net";
import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import { createSessionAsync, migrate } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { VAULT_MAX_BYTES, vaultRouter } from "../../server/civic/vault";

const app = express();
app.use("/vault", vaultRouter);
let base = "", server: ReturnType<typeof app.listen>;
beforeAll(async () => {
  migrate();
  await new Promise<void>((ok) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vault`; ok(); }); });
});
afterAll(() => { server.close(); });
afterEach(() => { delete process.env.VAULT_ENABLED; });

let phone = 9000000000;
async function member(): Promise<{ id: string; token: string }> {
  const p = await createPersonAsync({ phone: `+91${phone++}`, pin: "274913", consentVersion: "v1" });
  return { id: p.id, token: await createSessionAsync(p.id) };
}
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const key = () => crypto.randomBytes(61).toString("base64");
const blob = (n = 64) => crypto.randomBytes(n).toString("base64");
const rows = async (id: string) => Number((await identityDb().get<{ c: number }>("SELECT (SELECT COUNT(*) FROM vault_docs WHERE person_id = ?) + (SELECT COUNT(*) FROM vault_keys WHERE person_id = ?) AS c", [id, id]))!.c);

describe("personal document vault", () => {
  it("is not there unless VAULT_ENABLED=1", async () => {
    const m = await member();
    expect((await call("GET", "/", m.token)).status).toBe(404);
    expect((await call("PUT", "/key", m.token, { wrapped_key: key() })).status).toBe(404);
  });

  it("needs a session", async () => {
    process.env.VAULT_ENABLED = "1";
    expect((await call("GET", "/")).status).toBe(401);
    expect((await call("PUT", "/docs/pan", undefined, { data: blob() })).status).toBe(401);
  });

  it("keeps one file of each kind and returns it only to its owner", async () => {
    process.env.VAULT_ENABLED = "1";
    const a = await member(), b = await member();
    expect((await call("PUT", "/docs/pan", a.token, { data: blob() })).status).toBe(409); // no key yet
    const wrapped = key(), data = blob();
    expect((await call("PUT", "/key", a.token, { wrapped_key: wrapped })).status).toBe(200);
    expect((await call("PUT", "/docs/pan", a.token, { data: blob() })).status).toBe(200);
    expect((await call("PUT", "/docs/pan", a.token, { data })).status).toBe(200);
    const list = await (await call("GET", "/", a.token)).json();
    expect(list).toMatchObject({ wrapped_key: wrapped, docs: [{ kind: "pan", bytes: 64 }] });
    const got = await call("GET", "/docs/pan", a.token);
    expect(got.headers.get("cache-control")).toBe("private, no-store");
    expect(await got.json()).toEqual({ data });
    expect((await call("GET", "/docs/pan", b.token)).status).toBe(404);
    expect(await (await call("GET", "/", b.token)).json()).toEqual({ wrapped_key: null, docs: [] });
    // a second key would strand the documents
    expect((await call("PUT", "/key", a.token, { wrapped_key: key() })).status).toBe(409);
    expect((await call("DELETE", "/docs/pan", a.token)).status).toBe(200);
    expect((await call("GET", "/docs/pan", a.token)).status).toBe(404);
  });

  it("refuses unknown kinds, bad base64 and oversized files", async () => {
    process.env.VAULT_ENABLED = "1";
    const m = await member();
    await call("PUT", "/key", m.token, { wrapped_key: key() });
    expect((await call("PUT", "/docs/selfie", m.token, { data: blob() })).status).toBe(404);
    expect((await call("PUT", "/docs/pan", m.token, { data: "not base64!" })).status).toBe(400);
    expect((await call("PUT", "/docs/pan", m.token, { data: blob(8) })).status).toBe(400);
    expect((await call("PUT", "/docs/pan", m.token, { data: blob(VAULT_MAX_BYTES + 1) })).status).toBe(413);
  });

  it("is erased on request and with the account", async () => {
    process.env.VAULT_ENABLED = "1";
    const m = await member(), n = await member();
    for (const p of [m, n]) { await call("PUT", "/key", p.token, { wrapped_key: key() }); await call("PUT", "/docs/aadhaar", p.token, { data: blob() }); }
    expect((await call("DELETE", "/", m.token)).status).toBe(200);
    expect(await rows(m.id)).toBe(0);
    expect(await rows(n.id)).toBe(2);
    await deleteAccountAsync(n.id);
    expect(await rows(n.id)).toBe(0);
  });
});
