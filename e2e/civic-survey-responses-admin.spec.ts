import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { API, bearer, seedPerson } from './civic-seed';
import { makeSurvey } from './surveys-helpers';

// Real server: surveys are made and answered through the real routes; the admin is a real core role from the test-only seeding route.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('admin survey responses screen', () => {
  test('@E2E-280 the admin sees response counts for a survey, with no answers, and a link to the figures page', async ({ page, request }) => {
    const admin = await seedPerson(request, [{ role: 'admin' }]);
    const made = await makeSurvey(request, { open: true });
    const before = await (await request.get(`${API}/survey-admin/responses`, { headers: bearer(admin.token) })).json();
    const count0 = before.surveys.find((s: { id: string }) => s.id === made.id).responses.total;
    expect(count0).toBe(0);

    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, admin.token);
    await page.goto('/#/survey-responses');
    const row = page.locator(`[data-testid=sra-row][data-survey-id="${made.id}"]`);
    await expect(row).toContainText(made.title);
    await expect(row.getByTestId('sra-count')).toHaveText('0');
    await expect(row.getByRole('link', { name: /open figures/i })).toHaveAttribute('href', `#/surveys/${made.id}/figures`);
    await expect(page.getByTestId('survey-responses-admin')).not.toContainText(/age|gender|mandal/i);

    const bad = (await new AxeBuilder({ page }).include('[data-testid=survey-responses-admin]').withTags(TAGS).analyze()).violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(bad.map((v) => v.id)).toEqual([]);
  });

  test('@E2E-280 a survey panel member and a signed-out visitor are refused', async ({ page, request }) => {
    const panel = await seedPerson(request, [{ role: 'survey_panel', jurisdiction: 'TDP' }]);
    expect((await request.get(`${API}/survey-admin/responses`, { headers: bearer(panel.token) })).status()).toBe(403);
    expect((await request.get(`${API}/survey-admin/responses`)).status()).toBe(401);
    await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, panel.token);
    await page.goto('/#/survey-responses');
    await expect(page.getByTestId('gate-403').first()).toBeVisible();
  });
});
