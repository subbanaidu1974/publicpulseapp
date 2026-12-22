import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, request as pwRequest, test, type Page } from '@playwright/test';
import { API, bearer, findVillage, freshText, openCivicAs, report, seedPerson, uniq } from './civic-seed';
import { startOnCivicTab } from './civic-helpers';
import { startServer, type Instance } from './degraded-helpers';

/**
 * The move to the object store, seen from the screens (S-259). A profile photo and an issue photo are shown; the migration tool then copies the
 * files to the STAND-IN store (the local-folder object store in a throw-away folder: no bucket, no cloud); the same pages show the same photos,
 * byte for byte. The tool is the real one (scripts/media-migrate.ts --apply), run against this server's own databases and folders. Local files are
 * not removed (that is the separate finalize step). Nothing here touches a real data folder.
 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
// contexts made by hand do not inherit the config's video setting (E2E_VIDEO=1, folder E2E_VIDEO_DIR outside the repository)
const REC = process.env.E2E_VIDEO === '1' && process.env.E2E_VIDEO_DIR ? { recordVideo: { dir: process.env.E2E_VIDEO_DIR, size: { width: 1280, height: 720 } } } : {};
const beat = (page: Page, ms = 900) => page.waitForTimeout(ms);

let dir = '', server: Instance, env: Record<string, string>;
test.beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-e2e-migrate-'));
  env = {
    CIVIC_DB: path.join(dir, 'civic.db'), CIVIC_MEDIA_DIR: path.join(dir, 'issues'), PHOTO_SUBMISSIONS_DIR: path.join(dir, 'photos'), CONSULT_AUDIO_DIR: path.join(dir, 'audio'),
    MEDIA_STORE_DIR: path.join(dir, 'store'), MEDIA_DB: path.join(dir, 'content.db'), CIVIC_DEMO_PERSONAS: '1', RESIDENT_UPLOADS_ENABLED: '1', CIVIC_DEMO_NEWS: '0', CIVIC_PREVIEW_SOURCES: '0', CIVIC_FEED_ALLOW_LOCAL: '1',
    PANCHAYAT_UNITS_DIR: path.resolve('e2e/fixtures/panchayat'), CIVIC_OFFICER_APPLY_PER_IP_HOUR: '100000',
  };
  server = await startServer(undefined, env);
});
test.afterAll(async () => { await server?.stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test.describe('moving existing photos to the stand-in store (S-259)', () => {
  test.skip(({ isMobile }) => isMobile, 'recorded at desktop size only');

  test('@E2E-543 a profile photo and an issue photo show; the files are moved to the stand-in store; the same pages show the same photos', async ({ browser }) => {
    test.setTimeout(240_000);
    const api = await pwRequest.newContext({ baseURL: server.url });
    const me = await seedPerson(api, []);
    const village = await findVillage(api, 'Kolluru');
    const tag = `e2emove${uniq()}`;
    expect((await api.put(`${API}/identity/photo`, { headers: { ...bearer(me.token), 'content-type': 'image/png' }, data: PNG })).ok()).toBe(true);
    const up = await api.post(`${API}/issues/media`, { headers: { ...bearer(me.token), 'content-type': 'image/png' }, data: PNG });
    expect(up.status()).toBe(201);
    await report(api, me.token, { category: 'health', village: village.lgd, text: freshText(tag), photoRef: (await up.json()).ref });

    const ctx = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 720 }, ...REC });
    const page = await ctx.newPage();
    await startOnCivicTab(page, 'mine'); // the issue feed (and its search box) is on the "mine" tab; the page opens on "report"
    const seen: { url: string; sha: string }[] = [];
    page.on('response', async (r) => { if (/\/identity\/photo$|\/issues\/media\/|\/media\/[0-9a-f]{32}\/content/.test(r.url()) && r.ok()) { const body = await r.body().catch(() => null); if (body) seen.push({ url: r.url().replace(/^https?:\/\/[^/]+/, ''), sha: sha(body) }); } }); // a response cut off by the reload has no body to hash: it is not a photo shown
    const show = async () => {
      seen.length = 0;
      await openCivicAs(page, me.token);
      await expect(page.getByTestId('nav-user-photo').filter({ visible: true })).toBeVisible();
      const answered = page.waitForResponse((r) => r.url().includes(`q=${tag}`) && r.url().includes('/civic/issues?') && r.ok());
      await page.getByTestId('if-q').fill(tag); await answered;
      await expect(page.getByTestId('issue-feed')).toContainText(tag, { timeout: 15_000 });
      await page.getByTestId('issue-open').first().click();
      await expect(page.getByTestId('detail-photo')).toBeVisible();
      await beat(page, 1500);
      return [...new Set(seen.map((s) => s.sha))].sort();
    };
    try {
      console.log('STAND-IN STORE: a local folder stands in for the bucket; no cloud account or bucket exists.');
      const before = await show();
      expect(before.length).toBeGreaterThan(0);
      expect(fs.existsSync(env.MEDIA_STORE_DIR)).toBe(false); // nothing moved yet

      // the real tool, against this server's own databases and folders
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/media-migrate.ts', '--apply'], { env: { ...process.env, ...env }, cwd: process.cwd(), encoding: 'utf8', timeout: 120_000 });
      console.log(out);
      expect(out).toContain('all checksums match');
      const moved = fs.readdirSync(path.join(env.MEDIA_STORE_DIR, 'private'));
      expect(moved.length).toBe(2); // the profile photo and the issue photo
      await beat(page, 1500);

      await page.reload();
      const after = await show();
      expect(after).toEqual(before); // the same pages show the same photos
    } finally {
      await ctx.close(); await api.dispose();
    }
  });
});
