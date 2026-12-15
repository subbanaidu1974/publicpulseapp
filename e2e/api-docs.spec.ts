import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { freePort, startServer, type Instance } from './degraded-helpers';
import { serverEnv } from './server-env';

// S-309: a private server with API_DOCS_ENABLED=1 (the shared server has it off). Needs the one mount line in server.ts (sent to the lead).
test.describe('API reference at /api-docs', () => {
  test.describe.configure({ mode: 'serial' });
  let on: Instance, off: Instance;
  const dirs: string[] = [];
  async function start(extra: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-apidocs-e2e-')); dirs.push(dir);
    const port = await freePort();
    const lexicon = path.join(dir, 'lexicon.json');
    fs.copyFileSync(path.resolve('data/civic/moderation-lexicon.json'), lexicon);
    const env = serverEnv(port, { civicDb: path.join(dir, 'civic.db'), lexicon, countdayDir: path.join(dir, 'countday') }, process.env.E2E_BUILT === '1');
    return startServer(port, { ...env, ...extra });
  }
  test.beforeAll(async () => { on = await start({ API_DOCS_ENABLED: '1' }); off = await start({}); });
  test.afterAll(async () => { await on?.stop(); await off?.stop(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  test('@E2E-604 a visitor opens the reference, searches for a route and reads its description; with the setting off the address is not served', async ({ page, request }) => {
    await page.goto(`${on.url}/?state=AP&home=1`);
    await expect(page.getByTestId('state-switcher')).toBeVisible();
    await page.goto(`${on.url}/api-docs`);
    await expect(page.getByTestId('api-docs-title')).toBeVisible();
    await expect(page.getByTestId('api-docs-count')).toContainText(/\d+ operations/);
    const total = await page.locator('#rows tr').count();
    expect(total).toBeGreaterThan(300);
    await page.getByTestId('api-docs-search').fill('grievance-officer');
    await expect(page.getByTestId('api-docs-shown')).toContainText(/^\d+ of \d+ shown$/);
    const hits = page.locator('#rows tr:not([hidden])');
    expect(await hits.count()).toBeLessThan(total);
    await expect(hits.first()).toContainText('/households/grievance-officer');
    await expect(hits.first()).toContainText(/public/);
    await expect(hits.first().locator('td').last()).not.toBeEmpty(); // the description cell is read
    await page.getByTestId('api-docs-search').fill('zzzz-no-such-route');
    await expect(page.locator('#rows tr:not([hidden])')).toHaveCount(0);
    const spec = await request.get(`${on.url}/api-docs/openapi.json`);
    expect(spec.status()).toBe(200);
    expect((await spec.json()).paths['/households/grievance-officer'] ?? Object.keys((await spec.json()).paths).some((p: string) => p.includes('grievance-officer'))).toBeTruthy();
    const none = await request.get(`${off.url}/api-docs`);
    expect(none.status()).toBe(404);
    expect((await request.get(`${off.url}/api-docs/openapi.json`)).status()).toBe(404);
  });
});
