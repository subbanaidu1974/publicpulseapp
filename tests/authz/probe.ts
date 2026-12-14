/** Shared helpers for the authorisation probes: a running copy of the whole app and a way to turn a table entry into a request. */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildWholeApp, enableDevRoutes } from "./app";

export function setProbeEnv(): void {
  enableDevRoutes();
  process.env.ASSISTED_ENABLED = "1";
  process.env.ASSISTED_SUNSET_DATE = "2099-01-01";
  process.env.CIVIC_IVR_WEBHOOK_SECRET = "authz-probe-secret-not-a-real-one";
  process.env.CIVIC_TOTP_WINDOW = "60";
  process.env.MEDIA_UPLOADS_ENABLED = "1"; // the media storage routes answer 404 when off, which would prove nothing about who may call them (S-258)
  process.env.MEDIA_VIDEO_SERVING = "1"; // likewise the video routes (S-260)
}

export async function listen(): Promise<{ base: string; server: Server }> {
  const server = await new Promise<Server>((r) => { const s = buildWholeApp().outer.listen(0, "127.0.0.1", () => r(s)); });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const PARAMS: Record<string, string> = { mediaId: "0".repeat(32), uploadId: "0".repeat(32), videoId: "00000000-0000-4000-8000-000000000000", state: "AP", acNo: "1", lgd: "1", n: "1", seq: "1", purpose: "membership", level: "district", code: "1", type: "mla", group: "1" };

/** A concrete address for a route pattern. `over` replaces single parameters. */
export function concrete(path: string, over: Record<string, string> = {}): string {
  return path
    .replace(/:(\w+)\([^)]*\)(\.\w+)?/g, (_m, name, ext) => (over[name] ?? "ac") + (ext ?? ""))
    .replace(/:(\w+)/g, (_m, name) => encodeURIComponent(over[name] ?? PARAMS[name] ?? "x"))
    .replace(/\*/g, "x");
}

export interface Answer { status: number; json: { error?: unknown; code?: unknown } & Record<string, unknown>; text: string }
export async function send(base: string, method: string, path: string, o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const verb = method === "ALL" ? "GET" : method;
  const r = await fetch(base + path, {
    method: verb,
    headers: { ...(verb === "GET" ? {} : { "content-type": "application/json" }), ...(o.token ? { authorization: "Bearer " + o.token } : {}), ...o.headers },
    body: verb === "GET" ? undefined : JSON.stringify(o.body ?? {}),
    redirect: "manual",
  });
  const text = await r.text();
  let json: Answer["json"] = {};
  try { const v = JSON.parse(text); if (v && typeof v === "object") json = v; } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
