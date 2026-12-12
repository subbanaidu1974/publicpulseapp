/**
 * Copy the files that exist today into the object store (S-259). Dry run unless --apply. See docs/backend/MEDIA_STORAGE.md section 9.
 *
 *   npx tsx scripts/media-migrate.ts                         dry run over all three sources
 *   npx tsx scripts/media-migrate.ts --source issue_media --limit 20
 *   npx tsx scripts/media-migrate.ts --apply                 copy (twice is safe), then verify counts and checksums
 *   npx tsx scripts/media-migrate.ts --rollback              remove what this tool copied; local files and owning rows are never touched
 *   --json                                                   the report as JSON
 *
 * The target is the store the environment selects: MEDIA_S3_BUCKET (+ _ACCESS_KEY, _SECRET) means the S3-compatible bucket, otherwise the local folder.
 * Local copies are kept. Production with only the local-folder store is refused for --apply and --rollback (nothing real to copy to).
 */
import { isProductionEnv } from "../server/civic/guards";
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
  if (writes && isProductionEnv() && storeKind() === "local") { console.error("refused: production with the local-folder object store (set MEDIA_S3_BUCKET, MEDIA_S3_ACCESS_KEY and MEDIA_S3_SECRET first, S-258)"); return 2; }
  if (flag("--apply") && flag("--rollback")) { console.error("choose --apply or --rollback"); return 2; }

  if (flag("--rollback")) {
    const r = await rollbackMigration({ sources });
    console.log(flag("--json") ? JSON.stringify(r) : `rollback: removed ${r.removed} copied object(s), ${r.failed} failed. Local files and owning rows were not touched.`);
    return r.failed ? 1 : 0;
  }
  const report = await migrateMedia({ apply: flag("--apply"), sources, limit });
  console.log(flag("--json") ? JSON.stringify(report, null, 2) : formatMigrateReport(report));
  const failed = Object.values(report.sources).some((s) => s!.failed > 0) || (report.verified?.mismatches.length ?? 0) > 0;
  return failed ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
