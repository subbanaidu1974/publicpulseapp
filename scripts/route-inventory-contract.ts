/**
 * The one API contract (S-247): the generated paths of every route in the code, with the hand-written shared rules and media operations of
 * docs/backend/openapi.yaml laid over them. `npx tsx scripts/route-inventory-contract.ts [out.json]` writes it as one self-contained JSON file.
 */
import fs from "node:fs";
import path from "node:path";
import { loadShapes, openapiYaml, scanRoutes, type Shapes } from "./route-inventory-lib";
import { parseYaml, type Yaml } from "./route-inventory-yaml";

export type Obj = { [key: string]: Yaml };
export interface Contract extends Obj { paths: { [path: string]: Obj }; components: Obj }
export const METHODS = ["get", "post", "put", "patch", "delete"] as const;

const isObj = (v: Yaml | undefined): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** `./openapi.yaml#/x` in the generated paths points into the hand-written file, which becomes part of the same document. */
function localRefs(v: Yaml): Yaml {
  if (Array.isArray(v)) return v.map(localRefs);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "$ref" && typeof x === "string" ? x.replace(/^\.\/openapi\.yaml#/, "#") : localRefs(x)]));
}

export function mergeContract(design: Obj, generated: Obj): Contract {
  const paths: Contract["paths"] = {};
  for (const [p, ops] of Object.entries(generated.paths as Obj)) paths[p] = { ...(ops as Obj) };
  for (const [p, ops] of Object.entries(design.paths as Obj)) {
    const target = (paths[p] ??= {});
    for (const [method, op] of Object.entries(ops as Obj)) {
      const have = target[method];
      target[method] = isObj(have) ? { ...have, ...(op as Obj), responses: { ...(have.responses as Obj), ...((op as Obj).responses as Obj) } } : op;
    }
  }
  const info = { ...(design.info as Obj), title: "People Pulse API", version: "1.0.0" };
  return localRefs({ openapi: design.openapi, info, servers: design.servers, tags: design.tags ?? [], security: design.security ?? [], paths, components: design.components }) as Contract;
}

export function buildContract(root: string, shapes: Shapes = loadShapes(root)): Contract {
  const design = parseYaml(fs.readFileSync(path.join(root, "docs/backend/openapi.yaml"), "utf8")) as Obj;
  const generated = parseYaml(openapiYaml(scanRoutes(root).routes, shapes)) as Obj;
  return mergeContract(design, generated);
}

/** Every `$ref` in the document that does not point at something inside it. */
export function brokenRefs(doc: Yaml): string[] {
  const bad: string[] = [];
  const visit = (v: Yaml): void => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!isObj(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (k !== "$ref") { visit(x); continue; }
      let target: Yaml | undefined = typeof x === "string" && x.startsWith("#/") ? doc : undefined;
      for (const part of target === undefined ? [] : String(x).slice(2).split("/")) target = isObj(target) ? target[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
      if (target === undefined) bad.push(String(x));
    }
  };
  visit(doc);
  return bad;
}

/** Operations as "get /path", split by whether the contract says they exist yet. */
export function operations(c: Contract): { key: string; op: Obj; planned: boolean; atRoot: boolean }[] {
  return Object.entries(c.paths).flatMap(([p, ops]) => METHODS.filter((m) => isObj(ops[m])).map((m) => {
    const op = ops[m] as Obj;
    return { key: `${m.toUpperCase()} ${p}`, op, planned: op["x-status"] === "planned", atRoot: op["x-mount"] === "root" };
  }));
}

if (process.argv[1] && path.basename(process.argv[1]) === "route-inventory-contract.ts") {
  const out = process.argv[2] ?? "openapi.merged.json";
  const doc = buildContract(path.resolve(import.meta.dirname, ".."));
  const bad = brokenRefs(doc);
  if (bad.length) { console.error("unresolved $ref: " + bad.join(", ")); process.exit(1); }
  fs.writeFileSync(out, JSON.stringify(doc, null, 1) + "\n");
  console.log(`wrote ${operations(doc).length} operations to ${out}`);
}
