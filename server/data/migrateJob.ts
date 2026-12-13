/**
 * The migration job (S-275): one run that brings every database of the application to the current migrations, before the servers of a new
 * version start. It is the job a deploy runs once (`node dist/scripts/db-migrate.cjs`, scripts/db-migrate.ts); the servers themselves do not
 * migrate MySQL.
 *
 * Rules it keeps:
 *  - it uses `migrate()` of server/data/migrate.ts, so on MySQL each database is migrated under a named advisory lock: two jobs started at the
 *    same time (two deploy pipelines, a retry) wait for each other, and the second finds nothing left to apply;
 *  - it stops at the first failure and reports the databases it did not reach, so a half-migrated set is visible;
 *  - an applied migration that was edited afterwards is drift: the job refuses and says which, it never rewrites;
 *  - MySQL DDL cannot be rolled back (docs/backend/MIGRATIONS.md): a failed migration leaves what it did; fix the cause and run the job again, which finishes it.
 * It has no connection settings of its own: the caller passes open `Db` handles.
 */
import { migrate, migrationStatus, type Migration } from "./migrate";
import { sharedMigrations } from "./schema/shared";
import { auditMigrations } from "./schema/audit";
import { identityMysqlMigrations } from "./schema/identity";
import { issuesMysqlMigrations } from "./schema/issues";
import { surveyMysqlMigrations } from "./schema/survey";
import { historyMigrations } from "./repos/history";
import { IDEMPOTENCY_MIGRATIONS } from "./repos/idempotency";
import { MEDIA_MIGRATIONS } from "../media/db";
import type { Db } from "./types";

export interface JobSchema { name: string; migrations: () => Migration[] }

/** Every database the application owns, in the order they are migrated. `content` is the media store (server/media/db.ts, `pp_content`). */
export const JOB_SCHEMAS: JobSchema[] = [
  { name: "identity", migrations: identityMysqlMigrations },
  { name: "issues", migrations: issuesMysqlMigrations },
  { name: "survey", migrations: () => surveyMysqlMigrations() },
  { name: "audit", migrations: auditMigrations },
  { name: "shared", migrations: sharedMigrations },
  { name: "content", migrations: () => MEDIA_MIGRATIONS },
  { name: "history", migrations: historyMigrations },
  { name: "idempotency", migrations: () => IDEMPOTENCY_MIGRATIONS },
];

export interface JobTarget { name: string; db: Db }
export interface JobReport {
  name: string; engine: Db["engine"] | null;
  applied: string[]; pending: string[]; drift: string[];
  /** Set when this database failed, or when the job stopped before it ("not run: <name> failed"). */
  error?: string;
}
export interface JobResult { ok: boolean; reports: JobReport[] }
export interface JobOptions { statusOnly?: boolean; schemas?: JobSchema[] }

/** Migrate (or, with `statusOnly`, only look at) each target in `schemas` order. A target whose name is not a schema is an error before anything runs. */
export async function runMigrationJob(targets: JobTarget[], opts: JobOptions = {}): Promise<JobResult> {
  const schemas = opts.schemas ?? JOB_SCHEMAS;
  const byName = new Map(schemas.map((s) => [s.name, s]));
  for (const t of targets) if (!byName.has(t.name)) throw new Error(`no schema called "${t.name}" (known: ${schemas.map((s) => s.name).join(", ")})`);
  const ordered = schemas.map((s) => targets.find((t) => t.name === s.name)).filter((t): t is JobTarget => !!t);
  const reports: JobReport[] = [];
  let failed: string | null = null;
  for (const t of ordered) {
    const list = byName.get(t.name)!.migrations();
    if (failed) { reports.push({ name: t.name, engine: t.db.engine, applied: [], pending: [], drift: [], error: `not run: ${failed} failed` }); continue; }
    try {
      if (opts.statusOnly) {
        const st = await migrationStatus(t.db, list);
        reports.push({ name: t.name, engine: t.db.engine, applied: [], pending: st.pending, drift: st.drift });
        if (st.drift.length) failed = t.name;
      } else {
        const r = await migrate(t.db, list, { lockName: `pp_migrate:${t.name}` });
        reports.push({ name: t.name, engine: t.db.engine, applied: r.applied, pending: [], drift: [] });
      }
    } catch (e) {
      reports.push({ name: t.name, engine: t.db.engine, applied: [], pending: [], drift: [], error: (e as Error).message });
      failed = t.name;
    }
  }
  // With statusOnly, pending migrations are not a failure of the job itself; the caller decides (the script exits 1 on pending).
  return { ok: !reports.some((r) => r.error || r.drift.length), reports };
}

export function formatJob(r: JobResult, statusOnly = false): string {
  const lines = r.reports.map((x) => {
    if (x.error) return `${x.name}: FAILED ${x.error}`;
    if (x.drift.length) return `${x.name}: DRIFT ${x.drift.join(", ")} (an applied migration was edited; add a new one instead)`;
    if (statusOnly) return `${x.name}: ${x.pending.length ? "pending " + x.pending.join(", ") : "up to date"}`;
    return `${x.name}: ${x.applied.length ? "applied " + x.applied.join(", ") : "up to date"}`;
  });
  return lines.join("\n");
}
