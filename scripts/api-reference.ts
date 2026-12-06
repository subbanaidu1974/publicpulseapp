/**
 * A static, readable API reference (S-276), written from the one contract (scripts/route-inventory-contract.ts) into docs/backend/API_REFERENCE.md.
 * It lives in the repository and is not published anywhere. `npm run backend:reference` rewrites it; tests/backend/apiReference.test.ts fails when it is stale.
 */
import fs from "node:fs";
import path from "node:path";
import { buildContract, operations, type Contract, type Obj } from "./route-inventory-contract";
import type { Yaml } from "./route-inventory-yaml";

const isObj = (v: Yaml | undefined): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function paramNames(op: Obj, where: string): string[] {
  const ps = Array.isArray(op.parameters) ? op.parameters : [];
  return ps.filter(isObj).filter((p) => p.in === where).map((p) => String(p.name));
}

export function renderReference(c: Contract): string {
  const ops = operations(c).sort((a, b) => a.key.split(" ")[1].localeCompare(b.key.split(" ")[1]) || a.key.localeCompare(b.key));
  const byTag = new Map<string, typeof ops>();
  for (const o of ops) {
    const tags = Array.isArray(o.op.tags) && o.op.tags.length ? String(o.op.tags[0]) : "Other";
    byTag.set(tags, [...(byTag.get(tags) ?? []), o]);
  }
  const out: string[] = [
    "# API reference",
    "",
    "Generated from the contract by `npm run backend:reference` (scripts/api-reference.ts). Do not edit by hand. It is a repository file, not a published site.",
    "",
    `${ops.length} operations (${ops.filter((o) => o.planned).length} planned, not built yet). Error body of every route: \`{error, code, message, request_id}\`. Lists that page return \`next_cursor\`; pass it back as \`cursor\`. Writes that can be retried take an \`Idempotency-Key\` header. The full machine-readable contract, with the response shapes, is \`docs/backend/openapi.yaml\` plus \`openapi.routes.yaml\`.`,
    "",
  ];
  for (const [tag, list] of [...byTag.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(`## ${tag}`, "", "| Method | Path and query | Auth | Answers |", "|---|---|---|---|");
    for (const o of list) {
      const [method, p] = o.key.split(" ");
      const q = paramNames(o.op, "query");
      const hdr = paramNames(o.op, "header").filter((h) => /idempotency/i.test(h));
      const codes = isObj(o.op.responses) ? Object.keys(o.op.responses).sort().join(", ") : "";
      const auth = String(o.op["x-auth"] ?? (o.op.security ? "see contract" : ""));
      const bits = [q.length ? `?${q.join("&")}` : "", hdr.length ? "Idempotency-Key" : "", o.planned ? "planned" : ""].filter(Boolean).join("; ");
      out.push(`| ${method} | \`${p}\`${bits ? " " + esc(bits) : ""} | ${esc(auth)} | ${codes} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

export function referencePath(root: string): string { return path.join(root, "docs/backend/API_REFERENCE.md"); }

if (process.argv[1] && path.basename(process.argv[1]) === "api-reference.ts") {
  const root = path.resolve(import.meta.dirname, "..");
  const text = renderReference(buildContract(root));
  fs.writeFileSync(referencePath(root), text);
  console.log(`wrote ${text.split("\n").length} lines to docs/backend/API_REFERENCE.md`);
}
