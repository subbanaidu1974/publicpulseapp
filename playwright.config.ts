import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from '@playwright/test';
import { serverEnv } from './e2e/server-env';

const PORT = Number(process.env.PORT || 3000);
const baseURL = `http://localhost:${PORT}`;
// E2E_BUILT=1 runs against the production bundle (`npm run build` first); needed by specs that depend on hashed assets (service worker offline shell).
const BUILT = process.env.E2E_BUILT === "1";
// E2E_MYSQL_URL runs the shared web server with identity, issues, survey and audit on that MySQL server (scripts/e2e-mysql-server.ts).
const MYSQL = !!process.env.E2E_MYSQL_URL;
if (MYSQL && BUILT) throw new Error("E2E_MYSQL_URL runs the dev server only: do not set it together with E2E_BUILT=1");

// E2E_VIDEO=1 records a video of every test into E2E_VIDEO_DIR (default: a folder under the system temp directory). The folder must be OUTSIDE the repository: videos are evidence, not source.
// Playwright empties its output folder at the start of a run, so record each spec into its own folder (docs/roadmap/assignments/qa*.md).
const VIDEO = process.env.E2E_VIDEO === "1";
const VIDEO_DIR = path.resolve(process.env.E2E_VIDEO_DIR || path.join(os.tmpdir(), "publicpulse-e2e-video"));
if (VIDEO) {
  const rel = path.relative(path.resolve("."), VIDEO_DIR);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error(`E2E_VIDEO_DIR must be outside the repository (got ${VIDEO_DIR})`);
}

// The moderation specs approve lexicon changes, which rewrite the lexicon file: point the web server at a throwaway copy, never data/civic/.
const LEXICON = process.env.CIVIC_LEXICON_FILE || path.join(os.tmpdir(), `civic-e2e-lexicon-${process.pid}-${Date.now()}.json`);
if (!process.env.CIVIC_LEXICON_FILE && !process.env.TEST_WORKER_INDEX) fs.copyFileSync(path.resolve("data/civic/moderation-lexicon.json"), LEXICON);

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts/,
  ...(VIDEO ? { outputDir: VIDEO_DIR } : {}),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], ...(VIDEO ? { video: { mode: 'on' as const, size: { width: 1280, height: 720 } } } : {}) } },
    {
      name: 'mobile',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, ...(VIDEO ? { video: 'on' as const } : {}) },
    },
  ],
  webServer: {
    command: MYSQL ? 'npx tsx scripts/e2e-mysql-server.ts' : BUILT ? 'node dist/server.cjs' : 'npm run dev',
    url: baseURL,
    reuseExistingServer: !MYSQL, // a server already on the port would be on SQLite, and the run would claim to have tested MySQL
    timeout: 120_000,
    env: serverEnv(PORT, { civicDb: process.env.CIVIC_DB || path.join(os.tmpdir(), `civic-e2e-${process.pid}-${Date.now()}.db`), lexicon: LEXICON, countdayDir: process.env.COUNTDAY_DIR || path.join(os.tmpdir(), `civic-e2e-countday-${process.pid}-${Date.now()}`) }, BUILT),
  },
});
