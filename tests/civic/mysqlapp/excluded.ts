/** Files the MySQL application run leaves out, each with the reason. They still run on SQLite in `npx vitest run`. */
export const EXCLUDED: Record<string, string> = {
  "tests/civic/audit.switch.test.ts": "the start-up switch itself: it needs the process to start on the SQLite audit store (synchronous writer, frozen file); the MySQL run starts already switched",
  "tests/civic/issues.readIndexes.test.ts": "asks SQLite's EXPLAIN QUERY PLAN which SQLite index a read uses",
  "tests/civic/jobs.lease.test.ts": "has its own MySQL half, run by `npm run test:mysql` (MYSQL_TEST_URL)",
};
