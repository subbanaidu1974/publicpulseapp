// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onShed, POLL_DEGRADED_MS, POLL_OK_MS, reportShed, shedOf, useCountdown, useDegraded, type DegradedStatus, type ShedInfo } from "../../src/lib/degraded";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = (degraded: boolean): DegradedStatus => ({ degraded, read_only: false, reasons: [], since: null, retry_after_seconds: 60, banner: null, queue: { depth: 0, max: 10 } });
let latest: ReturnType<typeof useDegraded> | null = null;
function Probe() { latest = useDegraded(); return null; }
let root: Root, host: HTMLElement;
const setHidden = (h: boolean) => Object.defineProperty(document, "hidden", { value: h, configurable: true });
const respond = (...r: Array<{ ok: boolean; json?: unknown } | "throw">) => {
  const f = vi.fn(async () => { const n = r.length > 1 ? r.shift()! : r[0]; if (n === "throw") throw new Error("net"); return { ok: n.ok, json: async () => n.json } as Response; });
  vi.stubGlobal("fetch", f);
  return f;
};
const mount = async (el = createElement(Probe)) => { await act(async () => { root.render(el); }); };
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe("degraded hooks (S-46, E2E-56)", () => {
  beforeEach(() => { vi.useFakeTimers(); setHidden(false); latest = null; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("@E2E-56 polls at the healthy rate, then at the faster rate once degraded", async () => {
    const f = respond({ ok: true, json: status(false) }, { ok: true, json: status(true) });
    await mount();
    expect(latest!.status?.degraded).toBe(false);
    expect(latest!.failed).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
    await tick(POLL_OK_MS);
    expect(f).toHaveBeenCalledTimes(2);
    expect(latest!.status?.degraded).toBe(true);
    await tick(POLL_DEGRADED_MS);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("@E2E-56 a failed or malformed poll sets failed, keeps the last status and backs off", async () => {
    const f = respond({ ok: true, json: status(false) }, "throw", { ok: false }, { ok: true, json: { nope: 1 } }, { ok: true, json: status(false) });
    await mount();
    await tick(POLL_OK_MS);
    expect(latest!.failed).toBe(true);
    expect(latest!.status?.degraded).toBe(false);
    await tick(POLL_OK_MS * 2);
    expect(f).toHaveBeenCalledTimes(3);
    expect(latest!.failed).toBe(true);
    await tick(POLL_OK_MS * 4);
    await tick(POLL_OK_MS * 8);
    expect(latest!.failed).toBe(false);
  });

  it("@E2E-56 stays paused while the tab is hidden and polls at once when it shows again", async () => {
    setHidden(true);
    const f = respond({ ok: true, json: status(false) });
    await mount();
    expect(f).not.toHaveBeenCalled();
    setHidden(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(f).toHaveBeenCalledTimes(1);
    setHidden(true);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await tick(POLL_OK_MS * 2);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("@E2E-56 refresh polls again, and unmounting stops the timers", async () => {
    const f = respond({ ok: true, json: status(false) });
    await mount();
    await act(async () => { latest!.refresh(); });
    expect(f).toHaveBeenCalledTimes(2);
    await act(async () => { root.unmount(); });
    await tick(POLL_OK_MS * 3);
    expect(f).toHaveBeenCalledTimes(2);
    root = createRoot(host);
  });

  it("@E2E-56 a poll that answers after unmount is ignored", async () => {
    let release: (v: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { release = r; })));
    await mount();
    await act(async () => { root.unmount(); });
    await act(async () => { release({ ok: true, json: async () => status(true) } as Response); });
    expect(latest!.status).toBeNull();
    root = createRoot(host);
  });

  it("@E2E-56 the shed bus tells every listener, survives a throwing one and can be left", () => {
    const got: ShedInfo[] = [];
    const off1 = onShed(() => { throw new Error("bad listener"); });
    const off2 = onShed((s) => got.push(s));
    const s: ShedInfo = { shed: "otp", notice_en: "a", notice_te: "b", retry_after_s: 5, at: 1 };
    reportShed(s);
    expect(got).toEqual([s]);
    off1(); off2();
    reportShed(s);
    expect(got).toHaveLength(1);
    expect(shedOf({ shed: s })).toBe(s);
    expect(shedOf(null)).toBeNull();
    expect(shedOf(new Error("x"))).toBeNull();
  });
});

describe("useCountdown", () => {
  let seen: number[] = [];
  function Clock(p: { seconds: number; at: number }) { const n = useCountdown(p.seconds, p.at); seen.push(n); return null; }
  beforeEach(() => { vi.useFakeTimers(); seen = []; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); vi.useRealTimers(); });

  it("@E2E-56 counts whole seconds down to zero and stops ticking", async () => {
    await mount(createElement(Clock, { seconds: 3, at: Date.now() }));
    expect(seen.at(-1)).toBe(3);
    await tick(1000);
    expect(seen.at(-1)).toBe(2);
    await tick(2000);
    expect(seen.at(-1)).toBe(0);
    const n = seen.length;
    await tick(3000);
    expect(seen.length).toBe(n);
  });

  it("@E2E-56 restarts when given a new start time", async () => {
    await mount(createElement(Clock, { seconds: 10, at: Date.now() }));
    await tick(4000);
    expect(seen.at(-1)).toBe(6);
    await mount(createElement(Clock, { seconds: 10, at: Date.now() }));
    expect(seen.at(-1)).toBe(10);
  });
});
