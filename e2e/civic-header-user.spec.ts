import { test, expect } from '@playwright/test';
import { API, uniq } from './civic-seed';

// Real server: the person comes from the test-only seeding route with the display label chosen at sign-up.
test.describe('signed-in person in the top bar', () => {
  test('@E2E-281 the chosen label shows as an initial badge and, on wide screens, the name; nothing shows when signed out', async ({ page, request, isMobile }) => {
    const label = `Ravi ${uniq()}`;
    const r = await request.post(`${API}/e2e/person`, { data: { label } });
    expect(r.status()).toBe(201);
    const { token } = await r.json();

    await page.goto('/?state=AP');
    await expect(page.getByTestId('nav-user')).toHaveCount(0); // signed out: no badge

    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, token);
    await page.goto('/?state=AP&t=' + uniq());
    const chip = page.getByTestId('nav-user').filter({ visible: true });
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAttribute('title', label);
    await expect(chip).toContainText(label.slice(0, 1).toUpperCase());
    if (!isMobile) await expect(page.getByTestId('nav-user-name')).toHaveText(label);
    // the name is available to a screen reader on every width
    await expect(chip).toContainText(label);

    await page.getByTestId(isMobile ? 'sign-out-mobile' : 'sign-out').click();
    await expect(page.getByTestId('nav-user')).toHaveCount(0);
  });
});
