import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import type { Request, Response } from "express";
import { mergeContract, operations, type Contract, type Obj } from "../scripts/route-inventory-contract";
import { parseYaml } from "../scripts/route-inventory-yaml";

/**
 * The API reference at /api-docs (S-309, decision L10): a public, read-only page with the specification beside it, generated at first use from the
 * CHECKED-IN files docs/backend/openapi.yaml and docs/backend/openapi.routes.yaml (the same merge `npm run backend:openapi` validates). It does not
 * scan source code, calls no route and holds no secret. Behind API_DOCS_ENABLED=1; off (the default) the address answers 404 like any unknown page.
 *
 *   GET /api-docs               the page (search box, one row per operation)
 *   GET /api-docs/openapi.json  the merged specification
 *   GET /api-docs/api-docs.css, /api-docs/api-docs.js   page assets (the page's content policy allows only its own origin)
 */
export const apiDocsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => (env.API_DOCS_ENABLED ?? "").trim() === "1";

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface DocOp { method: string; path: string; tag: string; auth: string; params: string; answers: string; description: string; source: string; planned: boolean }

const NO_TEXT = "No written description in the contract yet.";
export function docOps(c: Contract): DocOp[] {
  return operations(c).map(({ key, op, planned }) => {
    const [method, p] = key.split(" ");
    const ps = (Array.isArray(op.parameters) ? op.parameters : []).filter(isObj).map((x) => `${String(x.name)} (${String(x.in)})`).join(", ");
    const text = String(op.summary ?? op.description ?? "").trim();
    return {
      method, path: p, planned,
      tag: Array.isArray(op.tags) && op.tags.length ? String(op.tags[0]) : "Other",
      auth: String(op["x-auth"] ?? (op.security ? "see contract" : "")),
      params: ps, answers: isObj(op.responses) ? Object.keys(op.responses).sort().join(", ") : "",
      description: text || NO_TEXT, source: String(op["x-source"] ?? ""),
    };
  }).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

export function renderPage(c: Contract): string {
  const ops = docOps(c);
  const rows = ops.map((o) => `<tr data-q="${esc((o.method + " " + o.path + " " + o.tag + " " + o.description + " " + o.auth).toLowerCase())}"><td>${o.method}</td><td><code>${esc(o.path)}</code>${o.planned ? " <em>(planned, not built)</em>" : ""}</td><td>${esc(o.tag)}</td><td>${esc(o.auth)}</td><td>${esc(o.params)}</td><td>${esc(o.answers)}</td><td>${esc(o.description)}${o.source ? ` <small>Source: <code>${esc(o.source)}</code></small>` : ""}</td></tr>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>People Pulse API reference</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/api-docs/api-docs.css"></head>
<body><main>
<h1 data-testid="api-docs-title">People Pulse API reference</h1>
<p data-testid="api-docs-count">${ops.length} operations. Paths are relative to <code>${esc(String(((c.servers as unknown[] | undefined)?.[0] as Obj | undefined)?.url ?? "/api/v1"))}</code>. Generated from the checked-in contract files; read only. The specification is at <a href="/api-docs/openapi.json">/api-docs/openapi.json</a>.</p>
<p>Who may call a route is the label in the Auth column (public, member, a role, admin, webhook). A route may still ask for its own proof, for example a one-time code.</p>
<label for="q">Search routes</label> <input id="q" data-testid="api-docs-search" type="search" autocomplete="off" placeholder="for example issues or POST /identity"> <span id="shown" data-testid="api-docs-shown" aria-live="polite"></span>
<table><thead><tr><th>Method</th><th>Path</th><th>Group</th><th>Auth</th><th>Parameters</th><th>Answers</th><th>Description</th></tr></thead><tbody id="rows">
${rows}
</tbody></table></main><script src="/api-docs/api-docs.js"></script></body></html>
`;
}

const CSS = "body{font:15px/1.5 system-ui,sans-serif;margin:1rem auto;max-width:90rem;padding:0 1rem;color:#1a1a1a}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.3rem .5rem;text-align:left;vertical-align:top}th{background:#f2f2f2}code{font-size:13px}input{font-size:16px;padding:.4rem;min-width:18rem}tr[hidden]{display:none}small{color:#555}";
const JS = "(function(){var q=document.getElementById('q'),rows=[].slice.call(document.querySelectorAll('#rows tr')),s=document.getElementById('shown');function f(){var t=q.value.trim().toLowerCase(),n=0;rows.forEach(function(r){var m=!t||r.getAttribute('data-q').indexOf(t)>=0;r.hidden=!m;if(m)n++;});s.textContent=n+' of '+rows.length+' shown';}q.addEventListener('input',f);f();})();";

let cache: { root: string; contract: Contract; page: string; json: string } | null = null;
function load(root: string) {
  if (cache && cache.root === root) return cache;
  const rd = (f: string) => fs.readFileSync(path.join(root, "docs/backend", f), "utf8");
  const contract = mergeContract(parseYaml(rd("openapi.yaml")) as Obj, parseYaml(rd("openapi.routes.yaml")) as Obj);
  cache = { root, contract, page: renderPage(contract), json: JSON.stringify(contract) };
  return cache;
}
/** For tests: forget the parsed contract. */
export function resetApiDocsCache(): void { cache = null; }

const HEAD = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", "Cache-Control": "no-cache" };
function sendText(res: Response, type: string, body: string) { res.set({ ...HEAD, "Content-Type": type }).send(body); }

/** Mount with `app.use("/api-docs", apiDocsRouter())` before the single-page-app fallback. `root` is where docs/backend lives (default: the working directory). */
export function apiDocsRouter(opts: { root?: string; env?: NodeJS.ProcessEnv } = {}): Router {
  const r = Router();
  const env = () => opts.env ?? process.env;
  const root = () => opts.root ?? process.cwd();
  r.use((req: Request, res: Response, next) => {
    if (!apiDocsEnabled(env())) return void res.status(404).type("text/plain").send("Not found"); // off: the address is not served
    if (req.method !== "GET" && req.method !== "HEAD") return void res.status(405).set("Allow", "GET, HEAD").type("text/plain").send("Read only");
    next();
  });
  const guarded = (fn: (res: Response, c: ReturnType<typeof load>) => void) => (_req: Request, res: Response) => {
    let c: ReturnType<typeof load>;
    try { c = load(root()); } catch { return void res.status(503).type("text/plain").send("The API reference files (docs/backend) are not part of this build."); }
    fn(res, c);
  };
  r.get(["/", ""], guarded((res, c) => sendText(res, "text/html; charset=utf-8", c.page)));
  r.get("/openapi.json", guarded((res, c) => sendText(res, "application/json; charset=utf-8", c.json)));
  r.get("/api-docs.css", (_req, res) => sendText(res, "text/css; charset=utf-8", CSS));
  r.get("/api-docs.js", (_req, res) => sendText(res, "application/javascript; charset=utf-8", JS));
  return r;
}
