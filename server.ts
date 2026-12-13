import express from "express";
import path from "path";
import dotenv from "dotenv";
import { createApiRouter, loadDatasets } from "./server/api";
import { createCivicRouter } from "./server/civic";
import { basemapRouter } from "./server/basemap";
import { buildApiApp } from "./server/security";
import { installConsole, log, obsRouter, requestContext } from "./server/obs";
import { migrationStatus, pingStores } from "./server/civic/core";
import { auditStoreModeFromEnv, enableAuditStore } from "./server/civic/core/auditSwitch";
import { auditDb } from "./server/civic/core/asyncBridge";
import { enableStores } from "./server/civic/core/storeSwitch";
import { assertAuditNotCutOver, probeAuditHead, recordAuditCutover } from "./server/data/auditCutoverGuard";
import { AUDIT_GENESIS, MysqlDb, mysqlConfigFromEnv } from "./server/data";
import { demoProvenance, isProductionEnv } from "./server/civic/guards";
import { reportUnlabelledRoutes } from "./server/authz/check";
import { jobsStatus } from "./server/civic/jobs";
import { installObservability } from "./server/shared/observability";
import { readOnlyWindow } from "./server/data/readOnlyWindow";
import { installGracefulShutdown } from "./server/shutdown";

dotenv.config();
installConsole(); // structured, redacted JSON logs for every console.* call (S-67)

async function startServer() {
  const PORT = Number(process.env.PORT) || 3000;
  // SERVE_BUILT=1 serves dist/ without Vite even when NODE_ENV is not "production" (smoke-testing the built bundle, see e2e/ops.spec.ts).
  const dev = process.env.NODE_ENV !== "production" && process.env.SERVE_BUILT !== "1";

  // S-253: PP_AUDIT_STORE=data moves the audit log to the database named by PP_DB_AUDIT_URL. Off by default; a wrong setting or an unready
  // or diverging target stops the start here, before any request can write an entry (docs/backend/AUDIT_STORE.md).
  // A start with the setting dropped AFTER the cutover would write into the frozen SQLite file and fork the chain: refused (server/data/auditCutoverGuard.ts).
  await assertAuditNotCutOver({
    mode: auditStoreModeFromEnv(),
    legacyHead: async () => { const r = await auditDb().get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1"); return r ? { seq: Number(r.seq), hash: r.hash } : { seq: 0, hash: AUDIT_GENESIS }; },
    probe: async () => { const cfg = mysqlConfigFromEnv("audit", process.env); if (!cfg) return null; const db = new MysqlDb({ ...cfg, poolSize: 1 }); try { return await probeAuditHead(db); } finally { await db.close().catch(() => undefined); } },
  });
  const auditSwitch = await enableAuditStore();
  if (auditSwitch.mode === "data") {
    log.info("audit store: data layer", { engine: auditSwitch.engine, head: auditSwitch.head?.seq });
  }

  // S-256: PP_<STORE>_STORE=data runs that civic store on MySQL. Off by default; refused unless the database is ready (storeSwitch.ts).
  const stores = await enableStores();
  if (stores.switched.length) log.info("civic stores: data layer", { stores: stores.switched });
  // recorded only now: a start refused by a store check leaves no record, so it can be undone by restoring the settings
  if (auditSwitch.mode === "data" && auditSwitch.head) recordAuditCutover(auditSwitch.head);

  // Civic router is mounted before any global body parser inside buildApiApp (S-57).
  const api = buildApiApp({
    dev,
    apiRouter: createApiRouter(loadDatasets()),
    civicRouter: createCivicRouter(),
  });

  // Outer app: request ids + access log + metrics for everything, and /healthz /readyz /metrics (S-67).
  const app = express();
  app.disable("x-powered-by");
  if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
  app.use(requestContext());
  installObservability(); // S-267: a readiness check per store, database and shared-store metrics
  app.use(obsRouter({
    dbPing: () => { pingStores(); },
    migrations: migrationStatus,
    jobs: jobsStatus,
    demoProvenance,
  }));
  app.use(readOnlyWindow()); // S-256: while the cutover window is on, every write answers 503 and reads carry on
  app.use(basemapRouter()); // S-191: self-hosted OpenStreetMap map background (404 when the file is not installed); before the API edge limiter, a map makes many small range requests
  app.use(api);
  if (!isProductionEnv()) reportUnlabelledRoutes([app, api], (m) => log.warn(m)); // S-263: a route with no authorisation label is said out loud

  // Vite Server Middleware Routing
  if (dev) {
    log.info("[Dev Server] Mounting Vite development middleware layers...");
    const { createServer: createViteServer } = await import("vite"); // dev only: vite is not needed (or installed) in production images
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    // /lite is its own page (S-75): never the SPA shell.
    app.get(["/lite", "/lite/"], async (req, res, next) => {
      try {
        const raw = await (await import("fs")).promises.readFile(path.join(process.cwd(), "lite.html"), "utf8");
        res.status(200).type("html").send(await vite.transformIndexHtml(req.originalUrl, raw));
      } catch (e) { next(e); }
    });
    app.use(vite.middlewares);
  } else {
    log.info("[Prod Server] Serving production static asset bundles...");
    const distPath = path.join(process.cwd(), "dist");
    app.get(["/lite", "/lite/"], (_req, res) => { res.setHeader("Cache-Control", "no-cache"); res.sendFile(path.join(distPath, "lite.html")); });
    // hashed build assets never change: cache them hard; everything else revalidates
    app.use("/assets", express.static(path.join(distPath, "assets"), { immutable: true, maxAge: "1y" }));
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    log.info(`Server fully operational on http://localhost:${PORT}`, { port: PORT, mode: dev ? "dev" : "production-bundle" });
  });
  // Node closes an idle connection after 5 s by default. A client or proxy that reuses it at that moment gets "connection reset", so keep idle
  // connections longer than any proxy in front does (60 s is the usual figure); headersTimeout must stay above keepAliveTimeout.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  installGracefulShutdown(server, { timeoutMs: Number(process.env.SHUTDOWN_GRACE_MS) || 25_000, log: (m) => log.info(m) }); // S-275: finish requests in flight on SIGTERM
}

startServer().catch((error) => {
  log.error("Critical server bootstrap error", { error });
  process.exit(1);
});
