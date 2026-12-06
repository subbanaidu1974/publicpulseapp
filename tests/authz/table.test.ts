import path from "node:path";
import express, { Router } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareWithTable, reportUnlabelledRoutes } from "../../server/authz/check";
import { mountedRoutes, routeKey } from "../../server/authz/mounted";
import { AUTHZ, devOnly, parseLabel } from "../../server/authz/table";
import { ROLE_NAMES, migrate, resetDbForTests } from "../../server/civic/core";
import { openapiYaml, scanRoutes } from "../../scripts/route-inventory-lib";
import { buildWholeApp, enableDevRoutes } from "./app";

const SWITCHES = ["CIVIC_E2E_SEED", "CIVIC_DEMO_PERSONAS"] as const;
const saved = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]]));
beforeAll(() => { resetDbForTests(); migrate(); });
afterAll(() => { for (const k of SWITCHES) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const build = (dev: boolean) => {
  for (const k of SWITCHES) delete process.env[k];
  if (dev) enableDevRoutes();
  const { outer, api } = buildWholeApp();
  return [outer, api];
};

describe("authorisation table against the running app (S-263) @E2E-360", () => {
  it("every mounted route has a label and every label has a mounted route", () => {
    const apps = build(true);
    expect(mountedRoutes(apps).length).toBeGreaterThan(350);
    expect(compareWithTable(apps)).toEqual({ unlabelled: [], stale: [] });
  });

  it("without the development switches the development and test routes are not mounted, and nothing else changes", () => {
    const { unlabelled, stale } = compareWithTable(build(false));
    expect(unlabelled).toEqual([]);
    expect(stale.sort()).toEqual([...AUTHZ.keys()].filter((k) => devOnly(k.split(" ")[1])).sort());
    expect(stale.length).toBeGreaterThan(0);
  });

  it("every role named in a label is a real role", () => {
    for (const [key, rule] of AUTHZ) for (const role of parseLabel(rule.auth).roles) expect(ROLE_NAMES as readonly string[], key).toContain(role);
  });
});

describe("labels flow into the generated contract (S-263) @E2E-366", () => {
  it("no operation is unclassified and each carries the label from the table", () => {
    const { routes, unmapped } = scanRoutes(path.resolve(__dirname, "../.."));
    expect(unmapped).toEqual([]);
    const yaml = openapiYaml(routes);
    expect(yaml).not.toContain("x-auth: unclassified");
    const lines = yaml.split("\n");
    const labelOf = (p: string, method: string) => {
      const from = lines.indexOf(`    ${method}:`, lines.indexOf(`  "${p}":`));
      return lines.slice(from).find((l) => l.includes("x-auth:"))?.split('"')[1];
    };
    expect(labelOf("/civic/audit/head", "get")).toBe("public");
    expect(labelOf("/civic/admin/role-requests", "get")).toBe("admin");
    expect(labelOf("/civic/admin/role-requests", "post")).toBe("admin+mfa");
    expect(labelOf("/civic/geo/hamlets/{id}/approve", "post")).toBe("role:moderator|admin");
    expect(yaml).not.toContain("${");
  });
});

describe("a route cannot be mounted without a label (S-263) @E2E-361", () => {
  const stray = () => {
    const app = express(), inner = Router(), deeper = Router();
    deeper.post("/added/:id", (_q, s) => void s.end());
    inner.use("/more-routes", deeper);
    inner.get(["/one", "/two"], (_q, s) => void s.end());
    app.use("/api/v1/civic/new-module", inner);
    app.all("/anything", (_q, s) => void s.end());
    return app;
  };

  it("the walk finds nested routers, arrays of paths and app.all, and each is reported", () => {
    const want = ["ALL /anything", "GET /api/v1/civic/new-module/one", "GET /api/v1/civic/new-module/two", "POST /api/v1/civic/new-module/more-routes/added/:id"];
    expect(mountedRoutes([stray()]).map(routeKey).sort()).toEqual(want);
    expect(compareWithTable([stray()]).unlabelled.sort()).toEqual(want);
  });

  it("the start-up check says so and never throws, also when it cannot read the app", () => {
    const said: string[] = [];
    expect(reportUnlabelledRoutes([stray()], (m) => said.push(m))).toHaveLength(4);
    expect(said.join()).toMatch(/4 route\(s\) have no authorisation label.*ALL \/anything/);
    const odd = express(), r = Router();
    r.get("/x", (_q, s) => void s.end());
    odd.use(/^\/odd(er)?/, r);
    said.length = 0;
    expect(reportUnlabelledRoutes([odd], (m) => said.push(m))).toEqual([]);
    expect(said.join()).toMatch(/could not check the authorisation table/);
    expect(() => mountedRoutes([odd])).toThrow(/cannot read/);
  });

  it("says nothing for the real app", () => {
    const said: string[] = [];
    expect(reportUnlabelledRoutes(build(false), (m) => said.push(m))).toEqual([]);
    expect(said).toEqual([]);
  });
});
