/** Builds the application the way server.ts does (outer app: operations and map routes; inner app: the API), without listening or Vite. */
import express from "express";
import { createApiRouter, loadDatasets } from "../../server/api";
import { apiDocsRouter } from "../../server/api-docs";
import { basemapRouter } from "../../server/basemap";
import { createCivicRouter } from "../../server/civic";
import { obsRouter } from "../../server/obs";
import { buildApiApp } from "../../server/security";

export function buildWholeApp(): { outer: express.Express; api: express.Express } {
  const api = buildApiApp({ dev: false, apiRouter: createApiRouter(loadDatasets()), civicRouter: createCivicRouter(), rateLimit: { burst: 1_000_000, perSecond: 1_000_000 } });
  const outer = express();
  outer.disable("x-powered-by");
  outer.use(obsRouter({ dbPing: () => {}, migrations: () => ({ applied: 0, pending: [], drift: [] }) as never, jobs: () => ({ jobs: [] }) as never, demoProvenance: () => [] }));
  outer.use(basemapRouter());
  outer.use("/api-docs", apiDocsRouter()); // S-309: mounted always, answers 404 unless API_DOCS_ENABLED=1
  outer.use(api);
  return { outer, api };
}

/** Every dev and test switch that adds routes. Set before buildWholeApp(). */
export function enableDevRoutes(): void {
  process.env.CIVIC_E2E_SEED = "1";
  process.env.CIVIC_DEMO_PERSONAS = "1";
  process.env.VAULT_ENABLED = "1";
}
