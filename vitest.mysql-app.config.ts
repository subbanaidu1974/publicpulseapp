/**
 * The application's own suites (tests/civic, tests/api, tests/server) with identity, issues, survey and audit on MySQL (S-250 to S-253, S-271):
 *   MYSQL_TEST_URL=mysql://root:pp_root@127.0.0.1:3307 npm run test:mysql:app
 * MYSQL_TEST_PREFIX (default pp_) names the throw-away databases, MYSQL_APP_WORKERS (default 4) how many files run at once.
 * What is left out, and why, is in tests/civic/mysqlapp/excluded.ts.
 */
import { defineConfig } from "vitest/config";
import { EXCLUDED } from "./tests/civic/mysqlapp/excluded";
import { MAX_WORKERS } from "./tests/civic/mysqlapp/globalSetup";

export default defineConfig({
  test: {
    include: ["tests/civic/**/*.test.ts", "tests/api/**/*.test.ts", "tests/server/**/*.test.ts"],
    exclude: Object.keys(EXCLUDED),
    environment: "node",
    env: { RESIDENT_UPLOADS_ENABLED: "1" },
    globalSetup: ["tests/civic/mysqlapp/globalSetup.ts"],
    setupFiles: ["tests/civic/mysqlapp/setup.ts"],
    maxWorkers: MAX_WORKERS,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
