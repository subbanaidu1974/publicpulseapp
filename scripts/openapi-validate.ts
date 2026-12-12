/**
 * Validates the merged API contract (S-276) and publishes it as one self-contained static page (docs/backend/api.html: no script, no
 * external font or stylesheet, so it can be served from any static host or opened from disk).
 *   npm run backend:openapi          validate, then rewrite docs/backend/api.html
 *   npm run backend:openapi -- --check   validate only (exit 1 on a problem)
 * No OpenAPI package is declared by this project, so the checks are the structural rules of OpenAPI 3.0 that break clients: version, info,
 * every $ref resolves, operationId unique, path templates matched by path parameters, every operation answers something with a valid status
 * code, security names exist (undeclared tags are legal OpenAPI and are not flagged).
 */
import fs from "node:fs";
import path from "node:path";
import { brokenRefs, buildContract, METHODS, operations, type Contract, type Obj } from "./route-inventory-contract";
import type { Yaml } from "./route-inventory-yaml";

const isObj = (v: Yaml | undefined): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

export function validateContract(c: Contract): string[] {
  const out: string[] = [];
  if (!/^3\.0\.\d+$/.test(String(c.openapi))) out.push(`openapi must be 3.0.x, found ${String(c.openapi)}`);
  const info = c.info;
  if (!isObj(info) || !info.title || !info.version) out.push("info.title and info.version are required");
  for (const r of brokenRefs(c)) out.push(`unresolved $ref ${r}`);
  const schemes = isObj(c.components) && isObj(c.components.securitySchemes) ? Object.keys(c.components.securitySchemes) : [];
  const ids = new Map<string, string>();
  const secNames = (sec: Yaml | undefined): string[] => (Array.isArray(sec) ? sec.filter(isObj).flatMap((s) => Object.keys(s)) : []);
  for (const n of secNames(c.security)) if (!schemes.includes(n)) out.push(`global security names unknown scheme ${n}`);
  for (const [p, item] of Object.entries(c.paths)) {
    if (!p.startsWith("/")) out.push(`path ${p} must start with /`);
    const templ = [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const m of METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      const key = `${m.toUpperCase()} ${p}`;
      const id = op.operationId === undefined ? undefined : String(op.operationId);
      if (id) { if (ids.has(id)) out.push(`operationId ${id} used by ${ids.get(id)} and ${key}`); ids.set(id, key); }
      const declared = new Set([...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])].flatMap((x) => {
        const r = isObj(x) && typeof x.$ref === "string" ? lookup(c, x.$ref) : x;
        return isObj(r) && r.in === "path" ? [String(r.name)] : [];
      }));
      for (const t of templ) if (!declared.has(t)) out.push(`${key}: path parameter {${t}} is not declared`);
      for (const d of declared) if (!templ.includes(d)) out.push(`${key}: declares path parameter ${d} that the path does not contain`);
      const responses = isObj(op.responses) ? Object.keys(op.responses) : [];
      if (!responses.length) out.push(`${key}: no responses`);
      for (const code of responses) if (!/^([1-5]\d\d|[1-5]XX|default)$/.test(code)) out.push(`${key}: invalid response code ${code}`);
      for (const n of secNames(op.security)) if (!schemes.includes(n)) out.push(`${key}: security names unknown scheme ${n}`);
    }
  }
  return out;
}

function lookup(doc: Yaml, ref: string): Yaml | undefined {
  let t: Yaml | undefined = doc;
  for (const part of ref.replace(/^#\//, "").split("/")) t = isObj(t) ? t[part] : undefined;
  return t;
}

const h = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderHtml(c: Contract): string {
  const ops = operations(c).sort((a, b) => a.key.split(" ")[1].localeCompare(b.key.split(" ")[1]) || a.key.localeCompare(b.key));
  const info = isObj(c.info) ? c.info : {};
  const rows = ops.map((o) => {
    const [m, p] = o.key.split(" ");
    const codes = isObj(o.op.responses) ? Object.keys(o.op.responses).sort().join(", ") : "";
    const params = (Array.isArray(o.op.parameters) ? o.op.parameters : []).filter(isObj).map((x) => String(x.name ?? x.$ref ?? "")).join(", ");
    return `<tr><td>${m}</td><td><code>${h(p)}</code></td><td>${h(String(o.op.operationId ?? ""))}</td><td>${h(String(o.op.summary ?? ""))}${o.planned ? " <em>(planned)</em>" : ""}</td><td>${h(params)}</td><td>${h(codes)}</td></tr>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${h(String(info.title ?? "API"))} reference</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1a1a1a}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.3rem .5rem;text-align:left;vertical-align:top}th{background:#f2f2f2}code{font-size:13px}</style></head>
<body><h1>${h(String(info.title ?? "API"))}</h1>
<p>Version ${h(String(info.version ?? ""))}. Generated from docs/backend/openapi.yaml and openapi.routes.yaml by <code>npm run backend:openapi</code>; do not edit. ${ops.length} operations (${ops.filter((o) => o.planned).length} planned, not built). Errors: <code>{error, code, message, request_id}</code>. Retried writes take an <code>Idempotency-Key</code> header.</p>
<table><thead><tr><th>Method</th><th>Path</th><th>Operation</th><th>Summary</th><th>Parameters</th><th>Answers</th></tr></thead><tbody>
${rows.join("\n")}
</tbody></table></body></html>
`;
}

export const htmlPath = (root: string): string => path.join(root, "docs/backend/api.html");

if (process.argv[1] && path.basename(process.argv[1]) === "openapi-validate.ts") {
  const root = path.resolve(import.meta.dirname, "..");
  const c = buildContract(root);
  const problems = validateContract(c);
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  console.log(`contract valid: ${operations(c).length} operations`);
  if (!process.argv.includes("--check")) { fs.writeFileSync(htmlPath(root), renderHtml(c)); console.log("wrote docs/backend/api.html"); }
}
