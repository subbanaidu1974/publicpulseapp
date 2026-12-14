/** Files the MySQL application run leaves out, each with the reason. They still run on SQLite in `npx vitest run`. */
// The media files belong to the media work and still seed and check through the SQLite handle, so on MySQL they would look at the wrong database.
// Converting them is a change to the tests only; take each line out as its file moves to the async bridge.
const MEDIA = "still seeds and checks through the synchronous SQLite handle (media tests not yet converted)";
export const EXCLUDED: Record<string, string> = {
  "tests/civic/audit.switch.test.ts": "the start-up switch itself: it needs the process to start on the SQLite audit store (synchronous writer, frozen file); the MySQL run starts already switched",
  "tests/civic/issues.readIndexes.test.ts": "asks SQLite's EXPLAIN QUERY PLAN which SQLite index a read uses",
  "tests/civic/jobs.lease.test.ts": "has its own MySQL half, run by `npm run test:mysql` (MYSQL_TEST_URL)",
  "tests/civic/media.admin.test.ts": MEDIA,
  "tests/civic/media.erasure.test.ts": MEDIA,
  "tests/civic/media.idempotency.test.ts": MEDIA,
  "tests/civic/media.migrate.test.ts": MEDIA,
  "tests/civic/media.nopersist.test.ts": MEDIA,
  "tests/civic/media.s3sim.test.ts": MEDIA,
  "tests/civic/media.transcode.test.ts": MEDIA,
};
