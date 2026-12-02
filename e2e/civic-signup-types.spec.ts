import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { openCivic, randomPhone } from './civic-helpers';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const serious = async (page: import('@playwright/test').Page, sel: string) =>
  (await new AxeBuilder({ page }).include(sel).withTags(TAGS).analyze()).violations.filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => v.id);

test.describe('sign-up by user type', () => {
  test('@E2E-282 sign-up asks who you are first; each type has its own banner and the choice can be changed', async ({ page }) => {
    await openCivic(page);
    await page.getByTestId('civic-signup-btn').click();
    await expect(page.getByTestId('su-type-chooser')).toBeVisible();
    for (const t of ['citizen', 'media', 'party']) await expect(page.getByTestId(`su-type-${t}`)).toBeVisible();
    expect(await serious(page, '[data-testid=signup-flow]')).toEqual([]);

    await page.getByTestId('su-type-party').click();
    await expect(page.getByTestId('su-type-header-party')).toBeVisible();
    await expect(page.getByTestId('consent-notice')).toBeVisible(); // consent still comes before any data is collected
    await page.getByTestId('su-type-change').click();
    await expect(page.getByTestId('su-type-chooser')).toBeVisible();
    await page.getByTestId('su-type-media').click();
    await expect(page.getByTestId('su-type-header-media')).toBeVisible();
    expect(await serious(page, '[data-testid=signup-flow]')).toEqual([]);
  });

  test('@E2E-282 a media sign-up gets a resident account, keeps the photo step, and is told access comes from an administrator', async ({ page, request }) => {
    await openCivic(page);
    await page.getByTestId('civic-signup-btn').click();
    await page.getByTestId('su-type-media').click();
    await page.getByTestId('consent-notice-check').check();
    await page.getByTestId('consent-notice-accept').click();
    await page.getByTestId('su-phone').fill(randomPhone());
    await page.getByTestId('su-send-otp').click();
    const otp = (((await page.getByTestId('dev-otp').textContent()) ?? '').match(/(\d{6})/)!)[1];
    await page.getByTestId('su-otp').fill(otp);
    await page.getByTestId('su-otp-next').click();
    await page.getByTestId('su-pin').fill('4821');
    await page.getByTestId('su-submit').click();

    await expect(page.getByTestId('photo-signup')).toBeVisible(); // photo and camera stay in sign-up for every type
    await expect(page.getByTestId('photo-camera')).toHaveAttribute('capture', 'user');
    await page.getByTestId('photo-skip').click();
    await expect(page.getByTestId('su-next-media')).toBeVisible();
    await expect(page.getByTestId('su-next-media')).toContainText(/administrator/i);
    expect(await serious(page, '[data-testid=su-next-media]')).toEqual([]);

    const token = await page.evaluate(() => sessionStorage.getItem('civic-token'));
    const me = await (await request.get('/api/v1/civic/identity/me', { headers: { authorization: `Bearer ${token}` } })).json();
    expect(me.role).toBe('resident'); // choosing media grants nothing
    expect(me.roles).toEqual([]);
    await page.getByTestId('su-next-continue').click();
    await expect(page.getByTestId('civic-signed-in')).toBeVisible();
  });
});
