/**
 * Builds or refreshes the history store from the generated/reference JSON: data/history.db (or HISTORY_DB), or the MySQL database named by
 * HISTORY_DB_URL. Usage: npm run history:build [-- --reset]   (--reset deletes the SQLite file first, discarding revision history and
 * office-holder intervals; it is refused for MySQL)
 */
import { buildHistory, closeHistoryMysql } from "../server/history/store";

try {
  const r = await buildHistory({ reset: process.argv.includes("--reset") });
  console.log(`[history] ${r.dbPath}${r.reset ? " (reset)" : ""}`);
  console.log(`[history] new revisions: ${r.revisions.length} (${r.revisions.map((x) => x.dataset).join(", ") || "none"}); unchanged: ${r.unchanged}`);
  if (r.missing.length) console.log(`[history] source files missing: ${r.missing.join(", ")}`);
  console.log("[history] rows:", JSON.stringify(r.counts));
} finally { await closeHistoryMysql(); }
