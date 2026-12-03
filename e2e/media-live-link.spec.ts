import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { API, bearer, openCivicAs, seedPerson } from './civic-seed';

// Real server, real browser. YouTube is never contacted: this drives only the admin screen and reads the public channel list.
test('@E2E-284 an admin pastes the live video link, the channel goes off, and a second admin switches it on', async ({ page, request, browser }) => {
  const a = await seedPerson(request, [{ role: 'admin' }]), b = await seedPerson(request, [{ role: 'admin' }]);
  const name = `Link TV ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const made = await (await request.post(`${API}/media/admin/sources`, { headers: bearer(a.token), data: { kind: 'live', name_en: name, site_url: 'https://www.youtube.com/@linktv', stream_url: 'https://www.youtube.com/channel/UCPXTXMecYqnRKNdqdVOGSFg/live', permission_note: 'Confirmed in writing by the channel', permission_date: '2026-11-21', contact: 'desk@example.net' } })).json();
  expect((await request.post(`${API}/media/admin/sources/${made.id}/enable`, { headers: bearer(b.token) })).status()).toBe(200);
  const streamOf = async () => ((await (await request.get(`${API}/media/live`)).json()).channels as { id: string; stream_url: string }[]).find((c) => c.id === made.id)?.stream_url;
  try {
    await openCivicAs(page, a.token);
    await page.goto('/#/media-admin');
    const row = page.getByTestId('ma-source').filter({ hasText: name });
    await row.getByTestId('ma-stream-link').fill('https://www.youtube.com/live/abcdefghijk');
    const bad = (await new AxeBuilder({ page }).include('[data-testid=ma-stream-form]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()).violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad.map((v) => v.id)).toEqual([]);
    await row.getByTestId('ma-stream-save').click();
    await expect(row.getByTestId('ma-state-label')).toHaveText('off');
    await expect(row.getByTestId('ma-enable')).toBeDisabled(); // the admin who changed the link cannot switch it on
    expect(await streamOf()).toBeUndefined();

    const other = await browser.newContext();
    const pb = await other.newPage();
    await openCivicAs(pb, b.token);
    await pb.goto('/#/media-admin');
    const rowB = pb.getByTestId('ma-source').filter({ hasText: name });
    await rowB.getByTestId('ma-enable').click();
    await expect(rowB.getByTestId('ma-state-label')).toHaveText('on');
    expect(await streamOf()).toBe('https://www.youtube.com/watch?v=abcdefghijk');
    await other.close();
  } finally {
    await request.post(`${API}/media/admin/sources/${made.id}/disable`, { headers: bearer(a.token) });
  }
});
