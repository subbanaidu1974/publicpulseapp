import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { openCivic, randomPhone } from './civic-helpers';
import { API, seedPerson } from './civic-seed';

// Real server, real browser. The picture is a tiny PNG; the page re-encodes it to a JPEG before it is sent. The camera input is checked for the capture hint
// (a phone opens its camera; a desktop browser shows a file chooser, which is what this test drives).
const PNG = { name: 'me.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') };
const headerPhoto = (page: import('@playwright/test').Page) => page.getByTestId('nav-user-photo').filter({ visible: true });

test.describe('profile photo', () => {
  test('@E2E-281 sign-up offers an optional photo step; a chosen picture is saved and shows in the top bar', async ({ page }) => {
    await openCivic(page);
    await page.getByTestId('civic-signup-btn').click();
    await page.getByTestId('su-type-citizen').click(); // sign-up now starts by asking who is signing up
    await page.getByTestId('consent-notice-check').check();
    await page.getByTestId('consent-notice-accept').click();
    await page.getByTestId('su-phone').fill(randomPhone());
    await page.getByTestId('su-send-otp').click();
    const otp = (((await page.getByTestId('dev-otp').textContent()) ?? '').match(/(\d{6})/)!)[1];
    await page.getByTestId('su-otp').fill(otp);
    await page.getByTestId('su-otp-next').click();
    await page.getByTestId('su-pin').fill('4821');
    await page.getByTestId('su-submit').click();

    await expect(page.getByTestId('photo-signup')).toBeVisible();
    await expect(page.getByTestId('photo-camera')).toHaveAttribute('capture', 'user');
    await expect(page.getByTestId('photo-skip')).toBeVisible(); // optional
    await page.getByTestId('photo-file').setInputFiles(PNG);
    await expect(page.getByTestId('photo-preview')).toBeVisible();
    await page.getByTestId('photo-use').click();
    await expect(page.getByTestId('civic-signed-in')).toBeVisible();
    await expect(headerPhoto(page)).toBeVisible();
  });

  test('@E2E-281 a signed-in person can see, change and remove the photo; only they can read it', async ({ page, request }) => {
    const me = await seedPerson(request, []);
    const other = await seedPerson(request, []);
    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, me.token);
    await openCivic(page);
    await page.getByTestId('photo-details').locator('summary').click();
    await expect(page.getByTestId('photo-none')).toBeVisible();
    const bad = (await new AxeBuilder({ page }).include('[data-testid=photo-manage]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()).violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad.map((v) => v.id)).toEqual([]);
    await expect(headerPhoto(page)).toHaveCount(0);

    await page.getByTestId('photo-camera').setInputFiles(PNG); // what a phone camera would hand over
    await page.getByTestId('photo-use').click();
    await expect(page.getByTestId('photo-msg')).toBeVisible();
    await expect(headerPhoto(page)).toBeVisible();

    const auth = (t: string) => ({ authorization: `Bearer ${t}` });
    const own = await request.get(`${API}/identity/photo`, { headers: auth(me.token) });
    expect(own.status()).toBe(200);
    expect(own.headers()['content-type']).toBe('image/jpeg');
    expect((await request.get(`${API}/identity/photo`, { headers: auth(other.token) })).status()).toBe(404);
    expect((await request.get(`${API}/identity/photo`)).status()).toBe(401);

    await page.getByTestId('photo-remove').click();
    await expect(headerPhoto(page)).toHaveCount(0);
    expect((await request.get(`${API}/identity/photo`, { headers: auth(me.token) })).status()).toBe(404);
  });
});
