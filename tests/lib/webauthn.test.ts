// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classify, createCredential, fromB64u, getAssertion, toB64u, webauthnSupported, WebAuthnClientError } from "../../src/lib/webauthn";

const bytes = (...n: number[]) => new Uint8Array(n);
const dom = (name: string) => Object.assign(new Error(name), { name });
const setCredentials = (c: unknown) => Object.defineProperty(navigator, "credentials", { value: c, configurable: true });
const regOptions = { challenge: toB64u(bytes(1, 2, 3)), rp: { id: "x.test", name: "X" }, user: { id: toB64u(bytes(9)), name: "u", displayName: "U" }, pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }], excludeCredentials: [{ type: "public-key" as const, id: toB64u(bytes(7)) }] };
const getOptions = { challenge: toB64u(bytes(4, 5)), rpId: "x.test", allowCredentials: [{ type: "public-key" as const, id: toB64u(bytes(8)) }] };

describe("browser WebAuthn helpers (notification sender console)", () => {
  beforeEach(() => { vi.stubGlobal("PublicKeyCredential", class {}); (window as unknown as Record<string, unknown>).PublicKeyCredential = class {}; });
  afterEach(() => { vi.unstubAllGlobals(); delete (window as unknown as Record<string, unknown>).PublicKeyCredential; });

  it("@E2E-47 base64url round-trips bytes, without padding or +/ characters", () => {
    const data = bytes(251, 255, 254, 0, 1);
    const s = toB64u(data);
    expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Array.from(new Uint8Array(fromB64u(s)))).toEqual(Array.from(data));
    expect(toB64u(data.buffer)).toBe(s);
    expect(toB64u(new Uint8Array(0))).toBe("");
  });

  it("@E2E-47 support is reported only when the browser has the credentials API", () => {
    setCredentials({ create: async () => null });
    expect(webauthnSupported()).toBe(true);
    setCredentials(undefined);
    expect(webauthnSupported()).toBe(false);
    delete (window as unknown as Record<string, unknown>).PublicKeyCredential;
    setCredentials({ create: async () => null });
    expect(webauthnSupported()).toBe(false);
  });

  it("@E2E-47 failures are classified into plain kinds", () => {
    expect(classify(dom("NotAllowedError")).kind).toBe("cancelled");
    expect(classify(dom("AbortError")).kind).toBe("cancelled");
    expect(classify(dom("InvalidStateError")).kind).toBe("already_registered");
    expect(classify(dom("SecurityError")).kind).toBe("insecure_context");
    expect(classify(dom("NotSupportedError")).kind).toBe("unsupported");
    expect(classify(dom("Other")).kind).toBe("failed");
    expect(classify(null).kind).toBe("failed");
    const own = new WebAuthnClientError("cancelled");
    expect(classify(own)).toBe(own);
    expect(new WebAuthnClientError("failed", "why").message).toBe("why");
  });

  it("@E2E-47 createCredential converts the options and the credential", async () => {
    const create = vi.fn(async () => ({ id: "cid", rawId: bytes(1).buffer, type: "public-key", response: { clientDataJSON: bytes(2).buffer, attestationObject: bytes(3).buffer } }));
    setCredentials({ create });
    const out = await createCredential(regOptions);
    expect(out).toEqual({ id: "cid", rawId: toB64u(bytes(1)), type: "public-key", response: { clientDataJSON: toB64u(bytes(2)), attestationObject: toB64u(bytes(3)) } });
    const sent = (create.mock.calls[0] as unknown as [{ publicKey: { excludeCredentials: unknown[] } }])[0];
    expect(sent.publicKey.excludeCredentials).toHaveLength(1);
    await createCredential({ ...regOptions, excludeCredentials: undefined });
  });

  it("@E2E-47 createCredential reports unsupported, a dismissed prompt and a browser error", async () => {
    setCredentials(undefined);
    await expect(createCredential(regOptions)).rejects.toMatchObject({ kind: "unsupported" });
    setCredentials({ create: async () => null });
    await expect(createCredential(regOptions)).rejects.toMatchObject({ kind: "cancelled" });
    setCredentials({ create: async () => { throw dom("InvalidStateError"); } });
    await expect(createCredential(regOptions)).rejects.toMatchObject({ kind: "already_registered" });
  });

  it("@E2E-47 getAssertion converts the assertion, with and without a user handle", async () => {
    const mk = (userHandle: ArrayBuffer | null) => ({ id: "cid", rawId: bytes(1).buffer, type: "public-key", response: { clientDataJSON: bytes(2).buffer, authenticatorData: bytes(3).buffer, signature: bytes(4).buffer, userHandle } });
    setCredentials({ create: async () => null, get: async () => mk(bytes(5).buffer) });
    const withHandle = await getAssertion(getOptions);
    expect(withHandle.response).toMatchObject({ signature: toB64u(bytes(4)), userHandle: toB64u(bytes(5)) });
    setCredentials({ create: async () => null, get: async () => mk(null) });
    expect("userHandle" in (await getAssertion(getOptions)).response).toBe(false);
  });

  it("@E2E-47 getAssertion reports unsupported, a dismissed prompt and a browser error", async () => {
    setCredentials(undefined);
    await expect(getAssertion(getOptions)).rejects.toMatchObject({ kind: "unsupported" });
    setCredentials({ get: async () => null, create: async () => null });
    await expect(getAssertion(getOptions)).rejects.toMatchObject({ kind: "cancelled" });
    setCredentials({ get: async () => { throw dom("SecurityError"); }, create: async () => null });
    await expect(getAssertion(getOptions)).rejects.toMatchObject({ kind: "insecure_context" });
  });
});
