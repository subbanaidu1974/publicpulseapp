import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContract, brokenRefs, operations, type Contract } from "../../scripts/route-inventory-contract";
import { parseYaml } from "../../scripts/route-inventory-yaml";
import { openapiYaml, scanRoutes } from "../../scripts/route-inventory-lib";
import { mountedRoutes } from "../../server/authz/mounted";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { buildWholeApp, enableDevRoutes } from "../authz/app";

const ROOT = path.resolve(__dirname, "../..");
const saved = { e: process.env.CIVIC_E2E_SEED, d: process.env.CIVIC_DEMO_PERSONAS };
let contract: Contract, live: Set<string>, outerOnly: Set<string>;
beforeAll(() => {
  resetDbForTests(); migrate(); enableDevRoutes();
  const { outer, api } = buildWholeApp();
  const asKey = (method: string, p: string) => `${method} ${p.replace(/:([A-Za-z_]\w*)(\([^)]*\))?/g, "{$1}")}`;
  live = new Set(mountedRoutes([api]).filter((r) => r.path.startsWith("/api/v1/")).map((r) => asKey(r.method, r.path.slice("/api/v1".length))));
  outerOnly = new Set(mountedRoutes([outer]).map((r) => asKey(r.method, r.path)));
  contract = buildContract(ROOT);
});
afterAll(() => {
  for (const [k, v] of [["CIVIC_E2E_SEED", saved.e], ["CIVIC_DEMO_PERSONAS", saved.d]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("one resolvable API contract (S-247) @E2E-367", () => {
  it("every $ref in the merged document, and in the two committed files together, points at something", () => {
    expect(brokenRefs(contract)).toEqual([]);
    expect(JSON.stringify(contract)).toContain('"#/components/responses/Error"');
    expect(JSON.stringify(contract)).not.toContain("openapi.yaml#");
  });

  it("the reference check does catch a broken one", () => {
    expect(brokenRefs({ a: { $ref: "#/components/schemas/Nope" }, b: [{ $ref: "elsewhere.yaml#/x" }], components: { schemas: {} } })).toEqual(["#/components/schemas/Nope", "elsewhere.yaml#/x"]);
  });

  it("operation ids are unique", () => {
    const ids = operations(contract).map((o) => String(o.op.operationId));
    expect(ids.filter((x, i) => ids.indexOf(x) !== i)).toEqual([]);
  });
});

describe("the contract against the running app, both ways (S-247) @E2E-368", () => {
  it("every route the app serves under /api/v1 is in the contract as built", () => {
    const built = new Set(operations(contract).filter((o) => !o.planned && !o.atRoot).map((o) => o.key));
    expect(live.size).toBeGreaterThan(330);
    expect([...live].filter((k) => !built.has(k))).toEqual([]);
  });

  it("every operation the contract says is built is served by the app", () => {
    const built = operations(contract).filter((o) => !o.planned);
    expect(built.filter((o) => !(o.atRoot ? outerOnly : live).has(o.key)).map((o) => o.key)).toEqual([]);
  });

  it("an operation marked planned is not served (take the mark off when it is built)", () => {
    expect(operations(contract).filter((o) => o.planned && live.has(o.key)).map((o) => o.key)).toEqual([]);
  });
});

describe("the contract file reader (S-247) @E2E-369", () => {
  it("reads maps, lists, flow values, quotes and text blocks", () => {
    expect(parseYaml('# c\na:\n  b: 1\n  "c d": "x: y"\n  e: |\n    one\n    two\n  list:\n    - { name: n, schema: { type: string, enum: [te, en] } }\n    - k: true\n      j: null\n    - plain\n  empty: {}\n'))
      .toEqual({ a: { b: 1, "c d": "x: y", e: "one\ntwo\n", list: [{ name: "n", schema: { type: "string", enum: ["te", "en"] } }, { k: true, j: null }, "plain"], empty: {} } });
  });

  it("refuses what it does not read instead of guessing", () => {
    for (const bad of ["a: &x 1", "a: >\n  folded", "a: { b: 1", "a: 1\na: 2", "a: 1\n   b: 2", "just text", 'a: { b: 1 } c']) expect(() => parseYaml(bad), bad).toThrow(/contract YAML line/);
  });

  it("reads both committed contract files", () => {
    for (const f of ["openapi.yaml", "openapi.routes.yaml"]) expect(parseYaml(fs.readFileSync(path.join(ROOT, "docs/backend", f), "utf8"))).toMatchObject({ openapi: "3.0.3" });
    expect(Object.keys((parseYaml(openapiYaml(scanRoutes(ROOT).routes)) as { paths: object }).paths).length).toBeGreaterThan(250);
  });
});
