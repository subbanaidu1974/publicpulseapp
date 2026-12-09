import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import { API, bearer, openCivicAs, seedPerson } from './civic-seed';
import { openHome, revealNav } from './helpers';
import { test } from './own-server';

/**
 * The three Media tabs for a signed-out visitor, on a phone and on a desktop (S-294 to S-297, S-299).
 * A local stand-in serves one outlet's headline feed and one channel's video feed; YouTube's player and pictures are stubbed in the browser.
 * Nothing real is contacted. The permission records below are invented test fixtures on a throw-away database.
 */
test.describe.configure({ mode: 'default' });
test.use({ serverName: 'media-feeds' });

const HEADLINES = ['గుంటూరులో తాగునీటి పథకం ప్రారంభం', 'Road repair begins near Vijayawada'];
const FRESH = { id: 'freshvideo1', title: 'Evening bulletin posted an hour ago' };
const OLD = { id: 'staleVideo1', title: 'Bulletin posted thirteen hours ago' };
const LIVE_OK = { id: 'liveworks01', name: 'Stand-in Live Two' };
const LIVE_REFUSED = { id: 'liverefused', name: 'Stand-in Live One' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let feeds: http.Server;
let feedBase = '';

test.beforeAll(async ({ playwright, ownServer }) => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  feeds = http.createServer((req, res) => {
    if (req.url === '/news.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?><rss><channel>${HEADLINES.map((t, i) => `<item><title>${t}</title><link>https://outlet.example.net/story-${i}</link><pubDate>${ago(0.5 + i).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`);
    } else if (req.url === '/videos.xml') {
      res.setHeader('content-type', 'application/atom+xml; charset=utf-8');
      const entry = (v: { id: string; title: string }, hours: number) => `<entry><title>${v.title}</title><link rel="alternate" href="https://www.youtube.com/watch?v=${v.id}"/><published>${ago(hours).toISOString()}</published></entry>`;
      res.end(`<?xml version="1.0" encoding="UTF-8"?><feed>${entry(FRESH, 1)}${entry(OLD, 13)}</feed>`);
    } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((r) => feeds.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(feeds.address() as AddressInfo).port}`;
  feedBase = base;

  const request = await playwright.request.newContext({ baseURL: ownServer.url });
  const a = await seedPerson(request, [{ role: 'admin' }]), b = await seedPerson(request, [{ role: 'admin' }]);
  const permission = { permission_note: 'Invented written permission for a browser test', permission_date: '2026-11-24', contact: 'desk@outlet.example' };
  const add = async (data: Record<string, string>) => {
    const made = await request.post(`${API}/media/admin/sources`, { headers: bearer(a.token), data: { ...data, ...permission, state: 'BOTH' } });
    expect(made.status(), await made.text()).toBe(201);
    const { id } = await made.json();
    expect((await request.post(`${API}/media/admin/sources/${id}/enable`, { headers: bearer(b.token) })).status()).toBe(200);
    if (data.feed_url) {
      const read = await request.post(`${API}/media/admin/sources/${id}/refresh`, { headers: bearer(b.token) });
      expect(read.status(), await read.text()).toBe(200);
    }
  };
  await add({ kind: 'news', name_en: 'Stand-in Daily', site_url: 'https://outlet.example.net/', feed_url: `${base}/news.xml`, lang: 'te' });
  await add({ kind: 'news', name_en: 'Stand-in TV', site_url: 'https://www.youtube.com/@standin', feed_url: `${base}/videos.xml`, lang: 'te' });
  for (const c of [LIVE_REFUSED, LIVE_OK]) await add({ kind: 'live', name_en: c.name, site_url: 'https://livetv.example.net/', stream_url: `https://www.youtube.com/watch?v=${c.id}`, lang: 'te' });
  await request.dispose();
});

test.afterAll(async () => { await new Promise<void>((r) => feeds.close(() => r())); });

test.beforeEach(async ({ page }) => {
  // The stub player of the refused channel says what YouTube says when a video may not be embedded; the others stay quiet.
  await page.route('https://www.youtube-nocookie.com/**', (r) => r.fulfill({
    status: 200, contentType: 'text/html',
    body: `<!doctype html><title>player</title><p>stand-in player</p>${r.request().url().includes(LIVE_REFUSED.id) ? `<script>setInterval(function () { parent.postMessage(JSON.stringify({ event: 'onError', info: 150 }), '*'); }, 300);</script>` : ''}`,
  }));
  await page.route('https://i.ytimg.com/**', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
});

/** Signed out, through the menu, as a visitor would. */
async function openMedia(page: Page, tab: 'news' | 'watch' | 'live') {
  await openHome(page, 'AP');
  if (!(await page.getByTestId('nav-media').isVisible())) await revealNav(page);
  await page.getByTestId('nav-media').click();
  await expect(page.getByTestId('media-home')).toBeVisible();
  await page.getByTestId(`media-tab-${tab}`).click();
}

test('@E2E-478 a signed-out visitor reads headlines in News, and no video is among them', async ({ page }) => {
  await openMedia(page, 'news');
  const news = page.getByTestId('media-panel-news');
  for (const title of HEADLINES) await expect(news.getByTestId('news-item').filter({ hasText: title }).first()).toBeAttached();
  await expect(news.getByTestId('news-item').first()).toBeVisible();
  await expect(news.getByText(FRESH.title)).toHaveCount(0);
  await expect(news.getByText(OLD.title)).toHaveCount(0);
});

test('@E2E-479 Watch lists a video from the last 12 hours and not one from 13 hours ago', async ({ page }) => {
  await openMedia(page, 'watch');
  await expect(page.getByTestId('wp-item').filter({ hasText: FRESH.title })).toBeVisible();
  await expect(page.getByTestId('wp-item').filter({ hasText: OLD.title })).toHaveCount(0);
});

test('@E2E-480 a live channel that YouTube refuses shows that it is unavailable and offers the next one', async ({ page }) => {
  await openMedia(page, 'live');
  const refused = page.getByTestId('live-channel').filter({ hasText: LIVE_REFUSED.name });
  await refused.getByTestId('live-pick').click();
  // Choosing the tab may already have started a player; press Play only when it is offered.
  const play = page.getByTestId('live-play');
  await expect(play.or(page.getByTestId('live-down')).or(page.getByTestId('live-yt-frame')).first()).toBeVisible();
  if (await play.isVisible()) await play.click();
  await expect(page.getByTestId('live-down')).toBeVisible();
  await expect(page.getByTestId('live-yt-frame')).toHaveCount(0); // YouTube's own error box is replaced
  await page.getByTestId('live-next').click();
  await expect(page.getByTestId('live-channel').filter({ hasText: LIVE_OK.name })).toHaveAttribute('data-current', '1');
  await expect(page.getByTestId('live-down')).toHaveCount(0);
});

test('@E2E-481 #/media/watch and #/media/live open their tab, survive a reload and start no player', async ({ page }) => {
  for (const tab of ['watch', 'live'] as const) {
    await page.goto('about:blank'); // a fresh load each time, as from a shared link
    await page.goto(`/?state=AP#/media/${tab}`);
    await expect(page.getByTestId(`media-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
    await page.reload();
    await expect(page.getByTestId(`media-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId(tab === 'watch' ? 'wp-item' : 'live-channel').first()).toBeVisible();
    await expect(page.locator('[data-testid=media-home] iframe')).toHaveCount(0);
  }
});

test('@E2E-482 on a 375 by 812 phone the first headline is on the first screen, with the preview banner showing', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  // The banner of a preview server takes room above the list, so it is switched on for this measurement.
  await page.route('**/api/v1/civic/media/preview', (r) => r.fulfill({ json: { preview: true } }));
  await openMedia(page, 'news');
  await expect(page.getByTestId('media-preview-banner')).toBeVisible();
  const title = page.getByTestId('media-panel-news').getByTestId('news-title').first();
  await expect(title).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  const box = (await title.boundingBox())!;
  expect(box.y + box.height, `first headline ends at ${Math.round(box.y + box.height)} px`).toBeLessThanOrEqual(812);
});

test('@E2E-473 media admin shows for a feed its last success, last error, failures in a row and next try', async ({ page, request }) => {
  const a = await seedPerson(request, [{ role: 'admin' }]), b = await seedPerson(request, [{ role: 'admin' }]);
  const made = await request.post(`${API}/media/admin/sources`, { headers: bearer(a.token), data: { kind: 'news', name_en: 'Stand-in Broken', site_url: 'https://broken.example.net/', feed_url: `${feedBase}/gone.xml`, state: 'BOTH', permission_note: 'Invented written permission for a browser test', permission_date: '2026-11-24', contact: 'desk@broken.example' } });
  const { id } = await made.json();
  expect((await request.post(`${API}/media/admin/sources/${id}/enable`, { headers: bearer(b.token) })).status()).toBe(200);
  await request.post(`${API}/media/admin/sources/${id}/refresh`, { headers: bearer(b.token) });
  try {
    await openCivicAs(page, a.token);
    await page.goto('/#/media-admin');
    const health = page.getByTestId('ma-source').filter({ hasText: 'Stand-in Broken' }).getByTestId('ma-health');
    await expect(health).toContainText('Last successnever');
    await expect(health).toContainText('the source answered 404');
    await expect(health).toContainText(/Failures in a row[1-9]/);
    await expect(health).not.toContainText('not scheduled yet');
    const good = page.getByTestId('ma-source').filter({ hasText: 'Stand-in Daily' }).getByTestId('ma-health');
    await expect(good).toContainText('Last errornone');
    await expect(good).toContainText('Failures in a row0');
  } finally { await request.post(`${API}/media/admin/sources/${id}/disable`, { headers: bearer(a.token) }); }
});
