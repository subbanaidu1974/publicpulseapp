import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderReference, referencePath } from "../../scripts/api-reference";
import { buildContract, operations } from "../../scripts/route-inventory-contract";

const ROOT = path.resolve(__dirname, "../..");

describe("static API reference (S-276) @E2E-317", () => {
  const contract = buildContract(ROOT);
  const text = renderReference(contract);

  it("lists every operation of the contract exactly once", () => {
    const rows = text.split("\n").filter((l) => /^\| (GET|POST|PUT|PATCH|DELETE) \|/.test(l));
    expect(rows.length).toBe(operations(contract).length);
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("docs/backend/API_REFERENCE.md is current", () => {
    const f = fs.readFileSync(referencePath(ROOT), "utf8").replace(/\r\n/g, "\n");
    expect(f, "run npm run backend:reference").toBe(text);
  });
});
