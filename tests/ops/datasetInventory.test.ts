import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { candidatesForDatabase, describeJson, inventory, inventoryMarkdown, ruleFor } from "../../scripts/dataset-inventory-lib";

/** S-255: the dataset inventory that feeds the files-or-MySQL decision records. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const put = (f: string, body: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), body); };

describe("dataset inventory (S-255) @E2E-303", () => {
  it("describes JSON shapes without reading anything else", () => {
    expect(describeJson("[1,2,3]")).toEqual({ rows: 3, shape: "array" });
    expect(describeJson('{"type":"FeatureCollection","features":[{},{}]}')).toEqual({ rows: 2, shape: "GeoJSON features" });
    expect(describeJson('{"meta":{},"results":[1,2,3,4],"x":[1]}')).toEqual({ rows: 4, shape: 'object, largest array "results"' });
    expect(describeJson("nope")).toEqual({ rows: null, shape: "not JSON" });
  });

  it("classifies by the first matching rule and keeps geometry out of the candidates", () => {
    expect(ruleFor("data/generated/geo/ac-AP.geojson").pattern).toBe("spatial-whole");
    expect(ruleFor("data/generated/geo/lgd-AP.json").pattern).toBe("keyed-lookup");
    expect(ruleFor("data/generated/history/prebifurcation.json").servedBy).toMatch(/HISTORY_DB_URL/);
    expect(ruleFor("data/reference/parties.json").pattern).toBe("whole-file");
  });

  it("lists sizes, gzip sizes and rows, skips images, and marks only large keyed datasets as candidates", () => {
    put("data/generated/elections.json", JSON.stringify({ results: Array.from({ length: 20000 }, (_, i) => ({ i, name: "row " + i })) }));
    put("data/generated/geo/ac-AP.geojson", JSON.stringify({ type: "FeatureCollection", features: Array.from({ length: 4000 }, (_, i) => ({ i, pad: "x".repeat(200) })) }));
    put("data/reference/parties.json", "[1,2]");
    put("data/generated/photos/a.png", Buffer.from([1, 2, 3]));
    const rows = inventory(root);
    expect(rows.map((r) => r.path)).toEqual(["data/generated/elections.json", "data/generated/geo/ac-AP.geojson", "data/reference/parties.json"]);
    const el = rows[0];
    expect(el.rows).toBe(20000);
    expect(el.gzipBytes).toBeLessThan(el.bytes);
    expect(candidatesForDatabase(rows).map((r) => r.path)).toEqual(["data/generated/elections.json"]);
    const md = inventoryMarkdown(rows);
    expect(md).toContain("| `data/generated/elections.json` |");
    expect(md).toContain("yes, measure");
    expect(md).toContain("3 files");
  });

  it("gives a missing directory no rows", () => { expect(inventory(root, ["data/none"])).toEqual([]); });
});
