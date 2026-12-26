import crypto from 'node:crypto';
import { expect, request as pwRequest, test, type Page } from '@playwright/test';
import { API, bearer, openCivicAs, seedPerson, stepUpAdmin } from './civic-seed';
import { clickMediaNav, openCivic } from './civic-helpers';
import { startMediaServer, type MediaServer } from './fixtures/media/server';

/**
 * An admin uploads a clip with captions; the same admin cannot approve it; a second admin reads the captions and approves; the clip shows in the
 * residents' list (S-260, wave 8 D3). The processing step is the STAND-IN transcoder (MEDIA_TRANSCODER=fake): it writes marked files that are not
 * video, so no real encode and no real playback is shown here. The file is a tiny invented clip, shaped like an MP4 only as far as the server needs.
 * The admin screen has no file chooser for a clip (it takes a link), so the clip goes up through the real upload routes and is registered by the
 * real admin route; everything after that is done on the screens.
 */
const M = `${API}/media`;
const TITLE = `Reading your result (SAMPLE clip) ${Date.now() % 100000}`;
const VTT = 'WEBVTT\n\n00:00.000 --> 00:02.000\nWelcome. This is a SAMPLE caption.\n\n00:02.000 --> 00:04.000\nThis clip is not real video.\n';
// contexts made by hand do not inherit the config's video setting (E2E_VIDEO=1, folder E2E_VIDEO_DIR outside the repository)
const REC = process.env.E2E_VIDEO === '1' && process.env.E2E_VIDEO_DIR ? { recordVideo: { dir: process.env.E2E_VIDEO_DIR, size: { width: 1280, height: 720 } } } : {};
const beat = (page: Page, ms = 900) => page.waitForTimeout(ms);

const box = (type: string, body: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
function clip(seconds: number): Buffer {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0isommp41', 'latin1')), box('moov', box('mvhd', mvhd)), box('mdat', Buffer.from('SAMPLE-not-a-picture'))]);
}

let server: MediaServer;
test.beforeAll(async () => { server = await startMediaServer({ MEDIA_VIDEO_SERVING: '1', MEDIA_TRANSCODER: 'fake', CIVIC_TOTP_WINDOW: '60' }); });
test.afterAll(async () => { await server?.stop(); });

test.describe('video pipeline with the stand-in transcoder (S-260)', () => {
  test.skip(({ isMobile }) => isMobile, 'recorded at desktop size only');

  test('@E2E-545 an admin uploads a clip with captions, cannot approve it, a second admin reads the captions and approves, and residents see it', async ({ browser }) => {
    test.setTimeout(240_000);
    const api = await pwRequest.newContext({ baseURL: server.url });
    const a = await seedPerson(api, [{ role: 'admin' }]);
    const b = await seedPerson(api, [{ role: 'admin' }]);
    const resident = await seedPerson(api, []);
    const totpA = await stepUpAdmin(api, a.token);
    await stepUpAdmin(api, b.token);

    // the clip goes up through the real routes (the screen takes a link, not a file) and is registered as a library video
    const bytes = clip(30);
    const t = await api.post(`${M}/uploads`, { headers: bearer(a.token), data: { purpose: 'video', content_type: 'video/mp4', filename: 'sample.mp4', size_bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } });
    expect(t.status()).toBe(201);
    const ticket = await t.json();
    expect((await api.put(ticket.url, { headers: ticket.headers, data: bytes })).status()).toBe(200);
    expect((await api.post(`${M}/uploads/${ticket.upload_id}/complete`, { headers: bearer(a.token) })).status()).toBe(200);
    const reg = await api.post(`${M}/admin/library-videos`, { headers: { ...bearer(a.token), 'x-totp-code': await totpA.next() }, data: { title_en: TITLE, credit: 'People Pulse, SAMPLE, 2026', confirm_neutral: true, confirm_rights: true, media_id: ticket.upload_id } });
    expect(reg.status(), await reg.text()).toBe(201);

    const ctxA = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 720 }, ...REC });
    const ctxB = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 720 }, ...REC });
    const ctxU = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 720 }, ...REC });
    try {
      const A = await ctxA.newPage(), B = await ctxB.newPage(), U = await ctxU.newPage();

      // ---- first screen: say what this recording is and is not ----
      await openCivicAs(A, a.token);
      await A.evaluate(() => {
        const d = document.createElement('div');
        d.setAttribute('data-testid', 'standin-banner'); d.setAttribute('role', 'note');
        d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#fff3b0;border-bottom:3px solid #000;padding:10px 16px;font:700 15px system-ui';
        d.textContent = 'STAND-IN TRANSCODER (SAMPLE clip): no real video is encoded or played in this recording. The processing step writes marked files that are not video.';
        document.body.appendChild(d);
      });
      console.log('STAND-IN TRANSCODER in use (MEDIA_TRANSCODER=fake): no real encode and no real playback are shown by this test.');
      await expect(A.getByTestId('standin-banner')).toBeVisible();
      await beat(A, 2500);

      // ---- ADMIN A: sees the clip pending, cannot approve it, adds captions and reads them back ----
      await A.goto('/#/videos-admin');
      const itemA = A.getByTestId('va-item').filter({ hasText: TITLE });
      await expect(itemA).toHaveAttribute('data-status', 'pending');
      await expect(itemA.getByTestId('va-approve')).toBeDisabled(); // the proposer cannot approve
      await expect(itemA).toContainText('another admin must approve it');
      await beat(A);
      await A.getByTestId('va-totp').fill(await totpA.next());
      await itemA.getByTestId('va-cap-en').setInputFiles({ name: 'captions-en.vtt', mimeType: 'text/vtt', buffer: Buffer.from(VTT) });
      await expect(A.getByTestId('va-msg')).toContainText('English captions saved');
      await beat(A);
      await itemA.getByTestId('va-cap-read').click();
      await expect(A.getByTestId('va-cap-text')).toContainText('This is a SAMPLE caption');
      await beat(A, 1500);

      // ---- RESIDENT: nothing yet ----
      await openCivicAs(U, resident.token); // the media test server has no demo sign-in, so the resident is a seeded person
      await clickMediaNav(U);
      await U.getByTestId('media-tab-ours').click();
      await expect(U.getByTestId('video-card').filter({ hasText: TITLE })).toHaveCount(0);
      await beat(U, 1200);

      // ---- ADMIN B: cannot approve without reading the captions; reads them; approves ----
      await openCivicAs(B, b.token);
      await B.goto('/#/videos-admin');
      const itemB = B.getByTestId('va-item').filter({ hasText: TITLE });
      await expect(itemB).toHaveAttribute('data-status', 'pending');
      await expect(itemB.getByTestId('va-approve')).toBeEnabled();
      await itemB.getByTestId('va-approve').click(); // without reading the captions
      await expect(B.getByRole('alert')).toBeVisible();
      await expect(itemB).toHaveAttribute('data-status', 'pending');
      await beat(B, 1200);
      await itemB.getByTestId('va-cap-read').click();
      await expect(B.getByTestId('va-cap-text')).toContainText('This is a SAMPLE caption');
      await beat(B, 1500);
      await itemB.getByTestId('va-approve').click();
      await expect(B.getByTestId('va-msg')).toContainText('Approved');
      await expect(itemB).toHaveAttribute('data-status', 'live');
      await beat(B, 1200);

      // ---- RESIDENT: the clip is in the list, with its captions track ----
      await U.reload();
      await openCivic(U);
      await expect(U.getByTestId('civic-signed-in')).toBeVisible();
      await clickMediaNav(U);
      await U.getByTestId('media-tab-ours').click();
      const card = U.getByTestId('video-list').getByTestId('video-card').filter({ hasText: TITLE }); // a library video is also in the library block, so the resident list is named
      await expect(card).toBeVisible();
      await expect(card.locator('track[kind="captions"]')).toHaveCount(1);
      await expect(card).toContainText('SAMPLE');
      await beat(U, 2500);
    } finally {
      await Promise.all([ctxA.close(), ctxB.close(), ctxU.close()]);
      await api.dispose();
    }
  });
});
