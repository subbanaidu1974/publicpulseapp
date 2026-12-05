/** Compares the routes an app serves with the authorisation table (S-263). Used by the test and by the start-up check outside production. */
import { mountedRoutes, routeKey } from "./mounted";
import { AUTHZ } from "./table";

export function compareWithTable(targets: unknown[]): { unlabelled: string[]; stale: string[] } {
  const live = new Set(mountedRoutes(targets).map(routeKey));
  return { unlabelled: [...live].filter((k) => !AUTHZ.has(k)), stale: [...AUTHZ.keys()].filter((k) => !live.has(k)) };
}

/**
 * Start-up check outside production: says which mounted routes have no label. It only logs (the test is what blocks a merge) and never throws,
 * so a problem in this check can never stop a server. Stale entries are not reported here: some routes are mounted only when a switch is on.
 */
export function reportUnlabelledRoutes(targets: unknown[], warn: (message: string) => void): string[] {
  try {
    const { unlabelled } = compareWithTable(targets);
    if (unlabelled.length) warn(`[authz] ${unlabelled.length} route(s) have no authorisation label in server/authz/table.ts: ${unlabelled.slice(0, 20).join("; ")}`);
    return unlabelled;
  } catch (e) {
    warn(`[authz] could not check the authorisation table: ${(e as Error).message}`);
    return [];
  }
}
