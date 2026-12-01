import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { API, bearer, seedPerson, uniq } from './civic-seed';

// Real server: the officer is a real core role made through the test-only seeding route. The board starts empty; every figure below is typed in by the spec.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('election commission officer board', () => {
  test('@E2E-279 the officer updates a stream, adds a requirement, a budget line and a poll date, and sees the loaded history and the ward-level gap', async ({ page, request }) => {
    const officer = await seedPerson(request, [{ role: 'eci_liaison' }]);
    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, officer.token);
    await page.goto('/#/eci-officer');
    await expect(page.getByTestId('eci-console')).toBeVisible();
    const u = uniq(); // the server keeps what earlier runs entered, so every row below carries its own tag

    const stream = page.getByTestId('eci-stream-state');
    await stream.getByLabel(/^owner/i).fill('Claude session A');
    await stream.getByLabel(/^status/i).selectOption('in_progress');
    await stream.getByRole('textbox', { name: /^progress/i }).fill('40');
    await stream.getByLabel(/^log note/i).fill(`drafted ${uniq()}`);
    await page.getByTestId('eci-save-state').click();
    await expect(page.getByTestId('eci-msg')).toBeVisible();
    await expect(stream.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');

    await page.getByLabel(/^requirement$/i).fill(`Polling station accessibility ${u}`);
    await page.getByTestId('eci-add-req').click();
    await expect(page.getByTestId('eci-req-row').filter({ hasText: u })).toHaveCount(1);

    await page.getByLabel(/^budget line$/i).fill(`Training of polling staff ${u}`);
    await page.getByLabel(/^planned/i).fill('5000000');
    await page.getByTestId('eci-add-budget').click();
    await expect(page.getByTestId('eci-budget-row').filter({ hasText: u })).toContainText('50,00,000');
    await expect(page.getByTestId('eci-budget-total')).toContainText('₹');

    await page.getByLabel(/^election$/i).fill('Assembly');
    await page.getByLabel(/^phase$/i).fill(`Polling ${u}`);
    await page.getByLabel(/^date/i).fill('2099-02-01');
    await page.getByTestId('eci-add-date').click();
    const row = page.getByTestId('eci-date-row').filter({ hasText: u });
    await expect(row).toContainText('2099-02-01');
    await expect(row).toContainText(/proposed/i);
    await expect(row.getByRole('button', { name: /mark announced/i })).toHaveCount(0); // no source link, so it cannot be announced

    await expect(page.getByTestId('eci-contest')).toHaveCount(8); // last four per state
    await expect(page.getByTestId('eci-ward')).toContainText(/not loaded/i);
    await expect(page.getByTestId('eci-ward')).toContainText(/State Election Commission/);

    const bad = (await new AxeBuilder({ page }).include('[data-testid=eci-console]').withTags(TAGS).analyze()).violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad.map((v) => v.id)).toEqual([]);
  });

  test('@E2E-279 a citizen without the role gets the 403 state and the API refuses writes', async ({ page, request }) => {
    const citizen = await seedPerson(request);
    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, citizen.token);
    await page.goto('/#/eci-officer');
    await expect(page.getByTestId('gate-403').first()).toBeVisible();
    const w = await request.post(`${API}/eci/budget`, { headers: bearer(citizen.token), data: { scope: 'central', label: 'nope nope', planned_inr: 1 } });
    expect(w.status()).toBe(403);
    expect((await request.get(`${API}/eci/overview`)).status()).toBe(401);
  });
});
