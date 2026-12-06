/**
 * Shapes of requests and responses (S-247): recorded from real requests (./scenarios.ts), kept in docs/backend/contract-shapes.json, and checked
 * here against fresh requests, so a response that gains, loses or retypes a field fails until the contract is recorded again.
 * Record: `RECORD_SHAPES=1 npx vitest run tests/contract/shapes.test.ts`, then `npm run backend:contract`.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildContract, brokenRefs, operations } from "../../scripts/route-inventory-contract";
import { SHAPES_FILE, loadShapes, type Shapes } from "../../scripts/route-inventory-lib";
import { AUTHZ, devOnly, parseLabel } from "../../server/authz/table";
import { derive, hasUnknownPart, merge, validate } from "../../server/http/schema";
import { contractKey, runScenarios, shapesFrom, type Run } from "./scenarios";

const ROOT = path.resolve(__dirname, "../..");
const RECORD = process.env.RECORD_SHAPES === "1";
let run: Run, committed: Shapes;
beforeAll(async () => {
  run = await runScenarios();
  if (RECORD) fs.writeFileSync(path.join(ROOT, SHAPES_FILE), "{\n" + Object.entries(shapesFrom(run.samples)).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n") + "\n}\n");
  committed = loadShapes(ROOT);
}, 120_000);

const routes = () => [...AUTHZ].filter(([k]) => k.includes(" /api/v1/") && !devOnly(k.split(" ")[1]));
const publicGets = () => routes().filter(([k, r]) => k.startsWith("GET ") && parseLabel(r.auth).kind === "public").map(([k]) => contractKey(k));

/** Public reads with no recorded shape, each with the reason. A new public read needs a request in scenarios.ts, not a line here. */
const PUBLIC_WITHOUT_SHAPE: Record<string, string> = {
  "GET /civic/media/blob": "answers only for a signed download link of a ready public object; uploads are off by default and no journey stores a public object yet (S-258, S-261)",
  "GET /civic/media/{mediaId}/content": "answers 200 only for a ready public object or an authorised reader of a private one; no journey uploads a file yet (S-258)",
};

describe("recorded shapes (S-247) @E2E-370", () => {
  it("every answer of a fresh run fits the recorded shape of its operation", () => {
    const bad: string[] = [];
    for (const s of run.samples) {
      const shape = committed[s.key], r = shape?.responses[String(s.status)];
      if (!r) { bad.push(`${s.key} ${s.status}: no recorded shape`); continue; }
      if (!s.type) { if (!r.none) bad.push(`${s.key} ${s.status}: answered without a body`); }
      else if (s.body === undefined) { if (r.content !== s.type) bad.push(`${s.key} ${s.status}: content type ${s.type}, recorded ${r.content}`); }
      else if (!r.schema) bad.push(`${s.key} ${s.status}: answered JSON, none recorded`);
      else bad.push(...validate(r.schema, s.body, "$", 3).map((e) => `${s.key} ${s.status} ${e}`));
      if (s.request !== undefined) bad.push(...(shape.request ? validate(shape.request, s.request, "$", 3) : ["no recorded request shape"]).map((e) => `${s.key} request ${e}`));
    }
    expect(bad).toEqual([]);
  });

  it("every recorded shape was seen in this run and belongs to an operation of the contract", () => {
    const seen = new Set(run.samples.map((s) => `${s.key} ${s.status}`));
    const recorded = Object.entries(committed).flatMap(([k, v]) => Object.keys(v.responses).map((status) => `${k} ${status}`));
    expect(recorded.filter((k) => !seen.has(k))).toEqual([]);
    const ops = new Set(routes().map(([k]) => contractKey(k)));
    expect(Object.keys(committed).filter((k) => !ops.has(k))).toEqual([]);
  });

  it("the shapes are part of the merged contract and its references still resolve", () => {
    const c = buildContract(ROOT, committed);
    expect(brokenRefs(c)).toEqual([]);
    const news = operations(c).find((o) => o.key === "GET /civic/media/news")!;
    expect(JSON.stringify(news.op.responses)).toContain('"properties"');
  });

  it("every public read has a shape, or is listed with the reason it has none", () => {
    const missing = publicGets().filter((k) => !committed[k]);
    expect(missing.filter((k) => !PUBLIC_WITHOUT_SHAPE[k]).map((k) => `${k} <- ${run.unanswered.get(k)}`)).toEqual([]);
    expect(Object.keys(PUBLIC_WITHOUT_SHAPE).filter((k) => !missing.includes(k)), "now has a shape: remove it from the list").toEqual([]);
  });

  it("the count in the API design document is the real one", () => {
    const all = routes().map(([k]) => contractKey(k));
    const shaped = all.filter((k) => committed[k]);
    const partly = shaped.filter((k) => Object.values(committed[k].responses).some((r) => r.schema && hasUnknownPart(r.schema)));
    const publicShaped = publicGets().filter((k) => committed[k]);
    const line = `Shapes recorded: ${shaped.length} of ${all.length} operations (${publicShaped.length} of ${publicGets().length} public reads); ${partly.length} of them have a part never observed.`;
    expect(fs.readFileSync(path.join(ROOT, "docs/backend/API_DESIGN.md"), "utf8")).toContain(line);
  });
});

describe("the shape tool (S-247) @E2E-371", () => {
  it("derives a shape that accepts what it saw and refuses a missing, added or retyped field", () => {
    const s = derive({ id: "a", n: 1, tags: ["x"], extra: null });
    expect(validate(s, { id: "b", n: 2, tags: [], extra: "now set" })).toEqual([]);
    expect(validate(s, { id: "b", n: 2, tags: [] })).toEqual(['$: is missing "extra"']);
    expect(validate(s, { id: "b", n: 2.5, tags: [], extra: null })).toEqual(["$.n: is number, expected integer"]);
    expect(validate(s, { id: "b", n: 2, tags: [3], extra: null, more: 1 })).toEqual(["$.tags[0]: is integer, expected string", '$: has a property "more" the contract does not list']);
    expect(validate(s, { id: null, n: 2, tags: [], extra: null })).toEqual(["$.id: is null"]);
    expect(validate(s, [])).toEqual(["$: is array, expected object"]);
  });

  it("merges samples: optional fields, nulls, numbers, alternatives and objects keyed by data", () => {
    const s = merge(derive([{ a: 1 }, { a: 1.5, b: "x" }, { a: null }]), derive([]));
    expect(s).toEqual({ type: "array", items: { type: "object", properties: { a: { type: "number", nullable: true }, b: { type: "string" } }, required: ["a"], additionalProperties: false } });
    const mixed = merge(derive("x"), merge(derive(2), derive(null)));
    for (const v of ["y", 3, null]) expect(validate(mixed, v)).toEqual([]);
    expect(validate(mixed, true)).toEqual(["$: matches none of the alternatives"]);
    const byYear = derive({ "2019": { seats: 1 }, "2024": { seats: 2 } });
    expect(validate(byYear, { "2029": { seats: 3 } })).toEqual([]);
    expect(validate(byYear, { "2029": { votes: 3 } })).not.toEqual([]);
    expect(hasUnknownPart(derive({ list: [] }))).toBe(true);
    expect(hasUnknownPart(byYear)).toBe(false);
    const byId = derive({ "0b7e6c1a-5a0e-4f7a-9d38-1f2a3b4c5d6e": "a" });
    expect(validate(byId, { "9c1d2e3f-0a1b-4c2d-8e3f-5a6b7c8d9e0f": "b" })).toEqual([]);
  });

  it("will not pass a schema it cannot check", () => {
    expect(validate({ type: "string", pattern: "x" } as never, "y")).toEqual(['$: the schema uses "pattern", which this validator does not check']);
  });
});
