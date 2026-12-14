/**
 * Copy the files that exist today into the object store (S-259). Dry run unless --apply. See docs/backend/MEDIA_STORAGE.md section 9.
 *
 *   npx tsx scripts/media-migrate.ts                         dry run over all three sources
 *   npx tsx scripts/media-migrate.ts --source issue_media --limit 20
 *   npx tsx scripts/media-migrate.ts --apply                 copy (twice is safe), then verify counts and checksums
 *   npx tsx scripts/media-migrate.ts --rollback              remove what this tool copied and clear media_id on the owning rows; local files are not touched
 *   npx tsx scripts/media-migrate.ts --finalize              dry run of removing local copies that are verified in the store
 *   npx tsx scripts/media-migrate.ts --finalize --apply --window-days N    remove them, for copies at least N days old (no default)
 *   --json                                                   the report as JSON
 *
 * The store switches (PP_<STORE>_STORE, storeSwitch.ts) apply here as in the server, so a switched store is not read from its frozen file.
 * Only --finalize --apply removes a local file. Production with only the local-folder store is refused for --apply and --rollback (nothing real to copy to).
 */
import { enableStores } from "../server/civic/core/storeSwitch";
import { isProductionEnv } from "../server/civic/guards";
import { finalizeMigration, formatFinalizeReport } from "../server/media/finalize";
import { formatMigrateReport, migrateMedia, rollbackMigration } from "../server/media/migrate";
import { storeKind } from "../server/media/service";
import { SOURCE_NAMES, type SourceName } from "../server/media/sources";

const args = process.argv.slice(2);
const flag = (n: string): boolean => args.includes(n);
const value = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

async function main(): Promise<number> {
  const only = value("--source");
  if (only !== undefined && !(SOURCE_NAMES as readonly string[]).includes(only)) { console.error(`unknown --source ${only} (one of ${SOURCE_NAMES.join(", ")})`); return 2; }
  const sources = only ? [only as SourceName] : undefined;
  const limit = value("--limit") === undefined ? undefined : Number(value("--limit"));
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) { console.error("--limit must be a positive whole number"); return 2; }
  const writes = flag("--apply") || flag("--rollback");
  if (writes && isProductionEnv() && storeKind() === "local") { console.error("refused: production with the local-folder object store (an S3-compatible store is needed first, S-257)"); return 2; }
  if (flag("--apply") && flag("--rollback")) { console.error("choose --apply or --rollback"); return 2; }

  if (flag("--finalize")) {
    if (flag("--rollback")) { console.error("choose --finalize or --rollback"); return 2; }
    const raw = value("--window-days") ?? process.env.MEDIA_ROLLBACK_WINDOW_DAYS;
    const windowDays = raw === undefined || raw.trim() === "" ? undefined : Number(raw);
    if (windowDays !== undefined && !(Number.isFinite(windowDays) && windowDays >= 0)) { console.error("--window-days must be a number of days, 0 or more"); return 2; }
    if (flag("--apply") && windowDays === undefined) { console.error("refused: state the rollback window with --window-days N (or MEDIA_ROLLBACK_WINDOW_DAYS)"); return 2; }
    const r = await finalizeMigration({ apply: flag("--apply"), sources, windowDays });
    console.log(flag("--json") ? JSON.stringify(r, null, 2) : formatFinalizeReport(r));
    return Object.values(r.sources).some((s) => s!.failed > 0) ? 1 : 0;
  }
  if (flag("--rollback")) {
    const r = await rollbackMigration({ sources });
    console.log(flag("--json") ? JSON.stringify(r) : `rollback: removed ${r.removed} copied object(s), ${r.failed} failed, ${r.kept} kept (no matching local file, or taken down). Local files were not touched.`);
    return r.failed ? 1 : 0;
  }
  const report = await migrateMedia({ apply: flag("--apply"), sources, limit });
  console.log(flag("--json") ? JSON.stringify(report, null, 2) : formatMigrateReport(report));
  const failed = Object.values(report.sources).some((s) => s!.failed > 0) || (report.verified?.mismatches.length ?? 0) > 0;
  return failed ? 1 : 0;
}

async function run(): Promise<number> {
  const stores = await enableStores();
  try { return await main(); } finally { await stores.close(); }
}

run().then((code) => { process.exitCode = code; }, (e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
