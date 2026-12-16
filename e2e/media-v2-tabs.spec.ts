import { expect, test, type Page } from '@playwright/test';
import { clickMediaNav } from './civic-helpers';
import { seedPerson } from './civic-seed';

/**
 * S-307: the Watch and News tabs read the v2 lists (GET /media/videos and GET /media/news with a cursor). The server answers are stood in for here with
 * made-up items, so this checks the screens and the requests they send: load more by cursor with no repeats, a revisit answered 304, and a missing
 * poster or rendition left out without an error. The real encode of a poster or rendition stays open in S-270.
 * The counts of first-page requests are exact only against the production bundle (E2E_BUILT=1 after npm run build): the dev server runs React StrictMode, which sends every first read twice.
 */
test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

interface Hit { url: string; cursor: string | null; ifNoneMatch: string | null; status: number }
const NEWS_PAGES: Record<string, { ids: number[]; next: string | null }> = { p1: { ids: [1, 2, 3, 4], next: 'c2' }, c2: { ids: [5, 6, 7, 8], next: 'c3' }, c3: { ids: [9, 10], next: null } };
const newsItem = (n: number) => ({ id: `n${n}`, title: `Story ${n} headline`, link: `https://publisher.example.org/${n}`, snippet: `Story ${n} summary.`, published_at: new Date(Date.UTC(2026, 10, 28, 10, 0, 0) - n * 60_000).toISOString(), outlet_en: 'Sample Daily', outlet_te: null, source_id: 's1', youtube: null, lang: 'en' });
const video = (n: number, over: Record<string, unknown> = {}) => ({
  id: `v${n}`, kind: 'link', title_en: `Library video ${n}`, title_te: null, source: 'Sample credit', live_at: new Date(Date.UTC(2026, 10, 28, 10, 0, 0) - n * 60_000).toISOString(),
  media_url: `https://media.example.org/v${n}.mp4`, media_type: 'video', note_en: null, note_te: null, transcript: null, poster_url: null, manifest_url: null, renditions: [], duration_ms: null, ...over,
});
const VIDEO_PAGES: Record<string, { items: object[]; next: string | null }> = {
  p1: { items: [video(1), video(2), video(3)], next: 'c2' }, c2: { items: [video(4), video(5), video(6)], next: 'c3' }, c3: { items: [video(7)], next: null },
};

/** Stands in for the two v2 lists. Every request is logged with the validator it carried and what it was answered. */
async function standIn(page: Page, o: { videos?: typeof VIDEO_PAGES } = {}) {
  const news: Hit[] = [], videos: Hit[] = [];
  const answer = (log: Hit[], pages: Record<string, { next: string | null } & Record<string, unknown>>, shape: (p: { next: string | null } & Record<string, unknown>) => object) => async (route: import('@playwright/test').Route) => {
    const u = new URL(route.request().url());
    const cursor = u.searchParams.get('cursor');
    const key = cursor ?? 'p1';
    const inm = route.request().headers()['if-none-match'] ?? null;
    const p = pages[key];
    if (!p) { log.push({ url: u.pathname + u.search, cursor, ifNoneMatch: inm, status: 400 }); return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'bad_cursor', message: 'start again' } }) }); }
    const etag = `"e2e-${log === news ? 'news' : 'videos'}-${key}"`;
    if (inm === etag) { log.push({ url: u.pathname + u.search, cursor, ifNoneMatch: inm, status: 304 }); return route.fulfill({ status: 304, headers: { etag } }); }
    log.push({ url: u.pathname + u.search, cursor, ifNoneMatch: inm, status: 200 });
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { etag, 'cache-control': 'no-store' }, body: JSON.stringify(shape(p)) });
  };
  await page.route('**/media/news*', answer(news, NEWS_PAGES as never, (p) => ({
    items: ((p as unknown as { ids: number[] }).ids).map(newsItem), digest: [], sources: [{ id: 's1', name_en: 'Sample Daily', name_te: null, stale: false }], label: 'publisher', next_cursor: p.next,
  })));
  await page.route('**/media/videos*', answer(videos, (o.videos ?? VIDEO_PAGES) as never, (p) => ({ items: (p as unknown as { items: object[] }).items, next_cursor: p.next })));
  await page.route('**/media/watch*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], window_hours: 12, updated_at: null, sources_pending: 0 }) }));
  await page.route('**/media/preview', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"preview":false}' }));
  await page.route('**/api/v1/civic/videocast', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], corrections: [] }) }));
  // the page's image policy allows only this site's own origin, so the poster is a path on this site (the server's public media origin is not set in this run)
  await page.route('**/e2e-media/**', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') }));
  await page.route('https://media.example.org/**', (r) => r.fulfill({ status: 200, contentType: r.request().url().endsWith('.jpg') ? 'image/png' : 'video/mp4', body: r.request().url().endsWith('.jpg') ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') : '' }));
  return { news, videos };
}

async function openMedia(page: Page, request: Parameters<typeof seedPerson>[0], tab: 'news' | 'watch') {
  const { token } = await seedPerson(request);
  await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, token);
  await page.goto('/?state=AP');
  await clickMediaNav(page);
  await page.getByTestId(`media-tab-${tab}`).click();
}
const titles = (page: Page, id: string) => page.getByTestId(id).allTextContents();
const unique = (a: string[]) => new Set(a).size === a.length;

test.describe('Watch and News tabs on the v2 lists (S-307)', () => {
  // Needs the production bundle: the dev server runs React StrictMode and sends every first read twice, so the request counts differ (CI runs this file with E2E_BUILT=1 after the production build).
  test.skip(process.env.E2E_BUILT !== '1', 'needs the production bundle: run npm run build, then E2E_BUILT=1');
  test('@E2E-572 News: "load more" asks for the next page by cursor and no story is listed twice', async ({ page, request }) => {
    const { news } = await standIn(page);
    await openMedia(page, request, 'news');
    await expect(page.getByTestId('news-item')).toHaveCount(4);
    await page.getByTestId('news-load-more').click();
    await expect(page.getByTestId('news-item')).toHaveCount(8);
    await page.getByTestId('news-load-more').click();
    await expect(page.getByTestId('news-item')).toHaveCount(10);
    await expect(page.getByTestId('news-load-more')).toHaveCount(0); // the last page has no next cursor
    expect(unique(await titles(page, 'news-title'))).toBe(true);
    expect(news.map((h) => h.cursor)).toEqual([null, 'c2', 'c3']);
    expect(news.every((h) => h.url.includes('limit=30'))).toBe(true);
  });

  test('@E2E-572 Watch: "load more" asks for the next page of the library by cursor and no video is listed twice', async ({ page, request }) => {
    const { videos } = await standIn(page);
    await openMedia(page, request, 'watch');
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await page.getByTestId('wp-load-more').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(6);
    await page.getByTestId('wp-load-more').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(7);
    await expect(page.getByTestId('wp-load-more')).toHaveCount(0);
    expect(unique(await page.getByTestId('wp-item').allTextContents())).toBe(true);
    expect(videos.map((h) => h.cursor)).toEqual([null, 'c2', 'c3']);
  });

  test('@E2E-573 a revisit sends the validator and is answered 304; the lists show again from the kept copy', async ({ page, request }) => {
    const { news, videos } = await standIn(page);
    await openMedia(page, request, 'news');
    await expect(page.getByTestId('news-item')).toHaveCount(4);
    await page.getByTestId('media-tab-live').click();
    await page.getByTestId('media-tab-news').click();
    await expect(page.getByTestId('news-item')).toHaveCount(4);
    await expect.poll(() => news.length).toBe(2);
    expect(news[0]).toMatchObject({ ifNoneMatch: null, status: 200 });
    expect(news[1]).toMatchObject({ ifNoneMatch: '"e2e-news-p1"', status: 304 });

    await page.getByTestId('media-tab-watch').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await page.getByTestId('media-tab-live').click();
    await page.getByTestId('media-tab-watch').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await expect.poll(() => videos.length).toBe(2);
    expect(videos[0]).toMatchObject({ ifNoneMatch: null, status: 200 });
    expect(videos[1]).toMatchObject({ ifNoneMatch: '"e2e-videos-p1"', status: 304 });
  });

  test('@E2E-574 a missing poster or rendition is left out without an error; one that is present is shown', async ({ page, request }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await standIn(page, {
      videos: {
        p1: {
          items: [
            video(1, { poster_url: '/e2e-media/poster-1.jpg', renditions: [{ url: 'https://media.example.org/v1-360.mp4', type: 'video/mp4', height: 360 }] }),
            video(2), // no poster, no renditions
            video(3, { poster_url: 'javascript:alert(1)', manifest_url: 'data:text/plain,x', renditions: [{ url: 'javascript:alert(1)' }, null, {}] }), // unusable values
          ], next: null,
        },
      },
    });
    await openMedia(page, request, 'watch');
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await expect(page.getByTestId('wp-poster')).toHaveCount(1); // only the usable poster is drawn
    const row = (n: number) => page.getByTestId('wp-item').filter({ hasText: `Library video ${n}` });
    await row(1).click();
    await expect(page.getByTestId('wp-title')).toHaveText('Library video 1');
    const video1 = page.getByTestId('wp-video');
    await expect(video1).toHaveAttribute('poster', '/e2e-media/poster-1.jpg');
    await expect(video1.locator('source[src="https://media.example.org/v1-360.mp4"]')).toHaveAttribute('type', 'video/mp4');
    for (const n of [2, 3]) {
      await row(n).click();
      await expect(page.getByTestId('wp-title')).toHaveText(`Library video ${n}`);
      const v = page.getByTestId('wp-video');
      await expect(v).not.toHaveAttribute('poster', /./);
      await expect(v).toHaveAttribute('src', `https://media.example.org/v${n}.mp4`);
      await expect(v.locator('source')).toHaveCount(0);
    }
    await expect(page.getByTestId('wp-fail')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('@E2E-575 a resident opens Watch and loads more, does the same on News, and going back shows the lists again with no second download', async ({ page, request }) => {
    const { news, videos } = await standIn(page);
    await openMedia(page, request, 'watch');
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await page.getByTestId('wp-load-more').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(6);
    expect(unique(await page.getByTestId('wp-item').allTextContents())).toBe(true);

    await page.getByTestId('media-tab-news').click();
    await expect(page.getByTestId('news-item')).toHaveCount(4);
    await page.getByTestId('news-load-more').click();
    await expect(page.getByTestId('news-item')).toHaveCount(8);
    expect(unique(await titles(page, 'news-title'))).toBe(true);

    // Going back: Watch shows its first page again, answered 304 (nothing downloaded twice).
    await page.getByTestId('media-tab-watch').click();
    await expect(page.getByTestId('wp-item')).toHaveCount(3);
    await expect.poll(() => videos.filter((h) => h.cursor === null).length).toBe(2);
    expect(videos.filter((h) => h.cursor === null)[1]).toMatchObject({ ifNoneMatch: '"e2e-videos-p1"', status: 304 });
    await page.getByTestId('media-tab-news').click();
    await expect(page.getByTestId('news-item')).toHaveCount(4);
    // The media page opens on News, so its first read (200) happened before Watch was opened; the visit above and this one are each a revalidation, answered 304.
    await expect.poll(() => news.filter((h) => h.cursor === null).length).toBe(3);
    const firstPages = news.filter((h) => h.cursor === null);
    expect(firstPages[0]).toMatchObject({ ifNoneMatch: null, status: 200 });
    for (const h of firstPages.slice(1)) expect(h).toMatchObject({ ifNoneMatch: '"e2e-news-p1"', status: 304 });
  });
});
