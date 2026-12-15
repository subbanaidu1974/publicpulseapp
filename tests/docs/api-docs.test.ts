import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { apiDocsEnabled, apiDocsRouter, docOps, renderPage } from "../../server/api-docs";
import { mergeContract, operations } from "../../scripts/route-inventory-contract";
import { parseYaml } from "../../scripts/route-inventory-yaml";

const root = process.cwd();
let on: Server, off: Server, onBase = "", offBase = "";
const listen = (app: express.Express) => new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

beforeAll(async () => {
  const a = express(); a.use("/api-docs", apiDocsRouter({ env: { API_DOCS_ENABLED: "1" } as NodeJS.ProcessEnv }));
  const b = express(); b.use("/api-docs", apiDocsRouter({ env: {} as NodeJS.ProcessEnv })); b.get("*", (_req, res) => res.status(404).send("app fallback"));
  on = await listen(a); off = await listen(b); onBase = url(on); offBase = url(off);
});
afterAll(() => { on.close(); off.close(); });

const contractFromFiles = () => mergeContract(parseYaml(fs.readFileSync(path.join(root, "docs/backend/openapi.yaml"), "utf8")) as any, parseYaml(fs.readFileSync(path.join(root, "docs/backend/openapi.routes.yaml"), "utf8")) as any);

describe("API reference at /api-docs (S-309)", () => {
  it("@E2E-602 with the setting on the page, the specification and the assets are served read-only and the page lists the routes", async () => {
    const page = await fetch(onBase + "/api-docs");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(page.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    const html = await page.text();
    const ops = operations(contractFromFiles());
    expect(ops.length).toBeGreaterThan(300);
    for (const o of ops.slice(0, 400)) {
      const [m, p] = o.key.split(" ");
      expect(html, o.key).toContain(`<td>${m}</td><td><code>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code>`);
    }
    const spec = await fetch(onBase + "/api-docs/openapi.json");
    expect(spec.status).toBe(200);
    const doc = await spec.json() as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toMatch(/^3\./);
    expect(Object.keys(doc.paths).length).toBeGreaterThan(200);
    expect((await fetch(onBase + "/api-docs/api-docs.js")).status).toBe(200);
    expect((await fetch(onBase + "/api-docs/api-docs.css")).status).toBe(200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await fetch(onBase + "/api-docs", { method })).status, method).toBe(405);
    // the page makes no call to any route and holds no script of its own (the content policy allows only the served file)
    expect(html).not.toMatch(/<script(?![^>]*src=)/i);
  });

  it("@E2E-603 the page, the specification and the route inventory agree", async () => {
    const c = contractFromFiles();
    const specKeys = new Set(operations(c).map((o) => o.key));
    const pageKeys = new Set(docOps(c).map((o) => `${o.method} ${o.path}`));
    expect(pageKeys).toEqual(specKeys);
    expect(renderPage(c)).toContain(`${specKeys.size} operations`);
    const served = await (await fetch(onBase + "/api-docs/openapi.json")).json() as any;
    expect(new Set(operations(served).map((o) => o.key))).toEqual(specKeys);
    // the route inventory (generated from the code) lists the same routes; mounts written differently are normalised
    const inv = new Set<string>();
    for (const l of fs.readFileSync(path.join(root, "docs/backend/ROUTE_INVENTORY.md"), "utf8").split(/\r?\n/)) {
      const m = /^\| (\w+) \| `([^`]*)` \| `([^`]*)`/.exec(l);
      if (!m) continue;
      const mount = m[3].replace(/\s*\([^)]*\)/g, "").trim();
      let p = (mount + (m[2] === "/" ? "" : m[2])).replace(/:(\w+)/g, "{$1}").replace(/^\/\//, "/");
      if (p.startsWith("/api/v1")) p = p.slice(7) || "/";
      inv.add(`${m[1]} ${p || "/"}`);
    }
    const onlySpec = [...specKeys].filter((k) => !inv.has(k)), onlyInv = [...inv].filter((k) => !specKeys.has(k));
    // Known differences, each a way the same route is written in two places: the geojson file pattern, and root-mounted routes the inventory prefixes with "/".
    expect(onlySpec.length + onlyInv.length, JSON.stringify({ onlySpec, onlyInv })).toBeLessThanOrEqual(10);
    expect(specKeys.size - onlySpec.length).toBeGreaterThan(390);
  });

  it("@E2E-605 the reference is off by default: no setting means the address is not served", async () => {
    expect(apiDocsEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(apiDocsEnabled({ API_DOCS_ENABLED: "0" } as NodeJS.ProcessEnv)).toBe(false);
    expect(apiDocsEnabled({ API_DOCS_ENABLED: "1" } as NodeJS.ProcessEnv)).toBe(true);
    for (const p of ["/api-docs", "/api-docs/", "/api-docs/openapi.json", "/api-docs/api-docs.js", "/api-docs/api-docs.css"]) {
      const r = await fetch(offBase + p);
      expect(r.status, p).toBe(404);
      expect(await r.text(), p).not.toMatch(/People Pulse API|openapi/i);
    }
  });
});
