/**
 * The routes an Express app really serves (S-263, S-247): walks the router stacks, so a route is seen however it was declared (a literal path,
 * a template string, an array of paths, a router mounted inside a router). Nothing here reads source files.
 */
export interface MountedRoute { method: string; path: string }

interface Layer { regexp?: RegExp & { fast_slash?: boolean }; route?: { path: unknown; methods: Record<string, boolean> }; handle?: { stack?: Layer[] } }

/** The literal prefix of a mounted router, read back from the regular expression Express 4 built for it. Throws for a prefix we cannot read, so nothing is silently left out. */
function prefixOf(layer: Layer): string {
  const re = layer.regexp;
  if (!re || re.fast_slash) return "";
  const m = /^\^((?:\\\/(?:[A-Za-z0-9_~-]|\\\.|\\-)+)+)\\\/\?\(\?=\\\/\|\$\)$/.exec(re.source);
  if (!m) throw new Error(`a router is mounted under a path this walker cannot read: ${re.source}`);
  return m[1].replace(/\\(.)/g, "$1");
}

const join = (prefix: string, p: string): string => (prefix + (p === "/" ? "" : p)) || "/";

function walk(stack: Layer[], prefix: string, out: Map<string, MountedRoute>): void {
  for (const layer of stack) {
    if (layer.route) {
      for (const p of Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]) {
        const verbs = Object.keys(layer.route.methods);
        for (const m of verbs.includes("_all") || verbs.length > 10 ? ["_all"] : verbs) { // app.all() registers every verb: one ALL entry
          const method = m === "_all" ? "ALL" : m.toUpperCase();
          const path = join(prefix, String(p));
          out.set(`${method} ${path}`, { method, path });
        }
      }
    } else if (layer.handle?.stack) walk(layer.handle.stack, prefix + prefixOf(layer), out);
  }
}

/**
 * Every route of the given apps or routers (typed loosely: Express keeps the stack in private fields). An Express app mounted inside another app
 * is opaque to its parent, so pass each app (server.ts: the outer app and the API app).
 */
export function mountedRoutes(targets: unknown[], at = ""): MountedRoute[] {
  const out = new Map<string, MountedRoute>();
  for (const t of targets as { _router?: { stack: Layer[] }; stack?: Layer[] }[]) {
    const stack = t._router?.stack ?? t.stack;
    if (stack) walk(stack, at, out);
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

export const routeKey = (r: MountedRoute): string => `${r.method} ${r.path}`;
