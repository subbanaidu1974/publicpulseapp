import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildContract } from "../../scripts/route-inventory-contract";
import { htmlPath, renderHtml, validateContract } from "../../scripts/openapi-validate";

const ROOT = path.resolve(__dirname, "../..");

describe("API contract validation and published page (S-276) @E2E-317", () => {
  const c = buildContract(ROOT);
  it("the merged contract is structurally valid OpenAPI 3.0", () => { expect(validateContract(c)).toEqual([]); });
  it("catches the faults that break clients", () => {
    const bad = JSON.parse(JSON.stringify(c));
    bad.paths["/x/{id}"] = { get: { operationId: "dup", responses: { "99": { description: "x" } } }, post: { operationId: "dup", responses: {} } };
    const p = validateContract(bad).join("\n");
    expect(p).toMatch(/path parameter \{id\} is not declared/);
    expect(p).toMatch(/operationId dup used by/);
    expect(p).toMatch(/invalid response code 99/);
    expect(p).toMatch(/no responses/);
  });
  it("docs/backend/api.html is current (run npm run backend:openapi)", () => {
    expect(fs.readFileSync(htmlPath(ROOT), "utf8").replace(/\r\n/g, "\n")).toBe(renderHtml(c));
  });
  it("the page is self-contained: no script, no external reference", () => {
    const h = renderHtml(c);
    expect(h).not.toMatch(/<script|https?:\/\/|<link/i);
  });
});
