import mysql from 'mysql2/promise';
import { test, expect } from '@playwright/test';
import { sharedToken, startOnCivicTab } from './civic-helpers';
import { openCivicAs } from './civic-identity-helpers';

// S-302 (decision L4). Needs the web server on MySQL: E2E_MYSQL_URL=mysql://root:pp_root@127.0.0.1:3307 PORT=3101 npx playwright test e2e/db-deadline.spec.ts
// (playwright.config.ts then starts scripts/e2e-mysql-server.ts). Without it this spec is skipped, never passed.
const URL_ = process.env.E2E_MYSQL_URL;
const PORT = Number(process.env.PORT || 3000);
const POOL = 10; // connections the issues store opens by default (server/data/mysqlAdapter.ts)

test.describe('database connection deadline (S-302)', () => {
  test.skip(!URL_, 'E2E_MYSQL_URL is not set: the web server is on SQLite, where there is no connection deadline');
  test.setTimeout(90_000);

  test('@E2E-504 every database connection held: the issues list shows "service busy, try again" within about 10 seconds, then loads once the connections are freed', async ({ page, request }) => {
    const u = new URL(URL_!);
    const locker = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: `e2e_${PORT}_issues` });
    let held: Promise<unknown>[] = [];
    const token = await sharedToken(request); // signed in before the tables are locked: the issues list is on the signed-in Civic tab
    try {
      // The table lock makes every read of the issue table wait while it holds its connection: with POOL of them waiting, none is left.
      await locker.query('LOCK TABLES issue WRITE');
      held = Array.from({ length: POOL + 2 }, (_, i) => request.get(`/api/v1/civic/issues?q=hold${i}-${Date.now()}`, { timeout: 60_000 }).catch(() => null));
      await page.waitForTimeout(1500);

      await startOnCivicTab(page, 'mine');
      const t0 = Date.now();
      await openCivicAs(page, token);
      const notice = page.getByTestId('banner-shed-text');
      await expect(notice).toContainText('service busy, try again', { timeout: 20_000 });
      expect(Date.now() - t0).toBeLessThan(20_000); // about the 10 s deadline plus page load, never a hung page
      await expect(page.getByTestId('degraded-banner')).toBeVisible();

      await locker.query('UNLOCK TABLES');
      await Promise.all(held);
      await page.waitForTimeout(500);
      const ok = await request.get(`/api/v1/civic/issues?q=after-${Date.now()}`);
      expect(ok.status()).toBe(200);
      await startOnCivicTab(page, 'mine');
      await openCivicAs(page, token);
      await expect(page.getByTestId('issue-feed')).toBeVisible({ timeout: 20_000 });
    } finally {
      await locker.query('UNLOCK TABLES').catch(() => undefined);
      await Promise.all(held).catch(() => undefined);
      await locker.end().catch(() => undefined);
    }
  });
});
