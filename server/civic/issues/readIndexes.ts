/**
 * Indexes for the reads of the issues store that scan a table (S-268). Each one is justified by `npm run perf:reads` (scripts/read-perf.ts) and
 * the numbers in docs/backend/READ_PERFORMANCE.md. They are plain `CREATE INDEX IF NOT EXISTS`, so the same text runs on SQLite and, through
 * the generated MySQL baseline (`npm run backend:schema`), on MySQL. Nothing is dropped or renamed (expand only).
 */
export const READ_INDEXES: string[] = [
  // issue detail: the timeline by issue; and appeals by issue (the moderation queue reads the pending appeal of every row it lists).
  // Rebuttals by issue got their index later (REBUTTAL_INDEX below): this list is frozen, databases have applied it.
  "CREATE INDEX IF NOT EXISTS issue_event_issue ON issue_event(issue_id, seq)",
  "CREATE INDEX IF NOT EXISTS issue_appeal_issue ON issue_appeal(issue_id, status, at)",
  // the public list (visible issues newest first, with its keyset cursor) and the moderation queue (one state, oldest first) both read one
  // moderation value in created_at order; a separate index on created_at alone was measured and the planner did not use it
  "CREATE INDEX IF NOT EXISTS issue_moderation ON issue(moderation, created_at, id)",
  // the public list of one village, newest first. Measured: with only the index above and no statistics, SQLite chose that one for a village
  // list too and the read went from 0.1 ms to 46 ms; this index gives the planner a better choice that needs no ANALYZE.
  "CREATE INDEX IF NOT EXISTS issue_village_created ON issue(village_lgd, created_at, id)",
  // the officer queue: visible issues in due order
  "CREATE INDEX IF NOT EXISTS issue_due ON issue(moderation, sla_due, id)",
];

/**
 * Officer rebuttals of one issue: the issue page reads them and every new rebuttal checks them for a time tie, and both scanned the whole table
 * (docs/backend/READ_PERFORMANCE.md). A migration of its own, because the list above has been applied. On MySQL the two columns are MEDIUMTEXT
 * in the frozen baseline, so the upgrade indexes a prefix (an issue id is shorter than 190 characters, an ISO time is 24) instead of rebuilding
 * the table.
 */
export const REBUTTAL_INDEX = "CREATE INDEX IF NOT EXISTS officer_rebuttal_issue ON officer_rebuttal(issue_id, at)";
