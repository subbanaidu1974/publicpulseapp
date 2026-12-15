import fs from 'node:fs';
import path from 'node:path';
import { expect, request as pwRequest, test } from '@playwright/test';
import { seedPerson } from './civic-seed';
import { startMediaServer, type MediaServer } from './fixtures/media/server';

/**
 * A resident sends a photo (S-306, S-258). The SIMULATED scanner takes a couple of seconds (MEDIA_SCANNER_SIM_DELAY_MS), so the photo can be seen
 * hidden while the check is pending and shown once it passes. A file carrying the simulator's marker, and a file over the size cap, are each
 * refused with a plain message. No screen of the app sends photos through the media service yet, so the page is a labelled test harness
 * (e2e/fixtures/media/upload-harness.html) served by this spec on the app's own address; every call it makes is a real call to the real routes.
 */
const HARNESS = fs.readFileSync(path.resolve('e2e/fixtures/media/upload-harness.html'), 'utf8');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MARKER = 'PP-SIMULATED-INFECTED-FILE-TEST-MARKER';
const CAP = 20_000; // MEDIA_MAX_BYTES_ISSUE_PHOTO for this server: a PNG over this is "too big"
// contexts made by hand do not inherit the config's video setting (E2E_VIDEO=1, folder E2E_VIDEO_DIR outside the repository)
const REC = process.env.E2E_VIDEO === '1' && process.env.E2E_VIDEO_DIR ? { recordVideo: { dir: process.env.E2E_VIDEO_DIR, size: { width: 1280, height: 720 } } } : {};
const beat = (page: import('@playwright/test').Page, ms = 900) => page.waitForTimeout(ms);

let server: MediaServer;
test.beforeAll(async () => {
  server = await startMediaServer({ MEDIA_SCAN_QUEUE: '1', MEDIA_SCANNER: 'simulated', MEDIA_SCANNER_SIM_DELAY_MS: '3000', MEDIA_MAX_BYTES_ISSUE_PHOTO: String(CAP) });
});
test.afterAll(async () => { await server?.stop(); });

test.describe('a resident sends a photo: hidden while checked, shown once it passes, refused with plain words (S-306)', () => {
  test.skip(({ isMobile }) => isMobile, 'recorded at desktop size only');

  test('@E2E-531 the photo is hidden while the check is pending and shown when it passes; an infected-marker file and a too-big file are refused plainly', async ({ browser }) => {
    test.setTimeout(180_000);
    const seeding = await pwRequest.newContext({ baseURL: server.url });
    const me = await seedPerson(seeding, []);
    await seeding.dispose();
    const ctx = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 720 }, ...REC });
    await ctx.route('**/__e2e/media-upload.html', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }));
    await ctx.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, me.token);
    const page = await ctx.newPage();
    try {
      await page.goto('/__e2e/media-upload.html');
      await expect(page.getByTestId('harness-banner')).toContainText('SIMULATED SCANNER');
      console.log('SIMULATED SCANNER in use: a file is "infected" only when it carries the simulator marker. No real virus scanner is involved.');
      await beat(page, 1500);

      // 1. a good photo: pending first, hidden, then shown
      await page.getByTestId('file').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG });
      await page.getByTestId('send').click();
      await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'checking');
      await expect(page.getByTestId('status')).toContainText('Checking your photo');
      await expect(page.getByTestId('photo')).toHaveCount(0); // hidden while the check is pending
      await beat(page, 1500);
      await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
      await expect(page.getByTestId('status')).toContainText('Your photo is saved');
      await expect(page.getByTestId('photo')).toBeVisible();
      await beat(page, 2000);

      // 2. a file carrying the simulator's marker: refused in plain words, nothing shown
      await page.getByTestId('file').setInputFiles({ name: 'bad.png', mimeType: 'image/png', buffer: Buffer.concat([PNG, Buffer.from(MARKER)]) });
      await page.getByTestId('send').click();
      await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'checking');
      await expect(page.getByTestId('photo')).toHaveCount(0);
      await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'refused', { timeout: 30_000 });
      await expect(page.getByTestId('status')).toHaveText('This file did not pass the safety check, so it was not kept.');
      await expect(page.getByTestId('photo')).toHaveCount(0);
      await beat(page, 2000);

      // 3. a file over the size cap: refused before anything is sent
      await page.getByTestId('file').setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.concat([PNG, Buffer.alloc(CAP + 1000, 0)]) });
      await page.getByTestId('send').click();
      await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'refused');
      await expect(page.getByTestId('status')).toHaveText(/This photo is too big\. The most we can take is \d+ KB\./);
      await expect(page.getByTestId('photo')).toHaveCount(0);
      await beat(page, 2000);
    } finally {
      await ctx.close();
    }
  });
});
