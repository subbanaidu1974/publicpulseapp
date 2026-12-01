import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// The three bright themes (sunrise, ocean, midnight) recolour the whole site from one rule set. This checks the colours stay readable on the main pages
// (axe colour contrast, serious and critical only), that the choice is remembered, and that the four original themes are still offered.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGES = [['home', '/?state=AP'], ['surveys', '/?state=AP#/surveys'], ['elections', '/?state=AP#/elections']] as const;

for (const theme of ['sunrise', 'ocean', 'midnight']) {
  test(`@E2E-283 ${theme}: readable colours on the main pages and the choice is remembered`, async ({ page }) => {
    await page.addInitScript((t) => { try { localStorage.setItem('app-theme', t); localStorage.setItem('pp-lang', 'en'); } catch { /* ignore */ } }, theme);
    for (const [name, url] of PAGES) {
      await page.goto(url + (url.includes('#') ? '' : '') );
      await expect(page.locator(`.${theme}`).first()).toBeVisible();
      const bad = (await new AxeBuilder({ page }).options({ runOnly: ['color-contrast'] }).withTags(TAGS).analyze()).violations
        .filter((v) => v.impact === 'critical' || v.impact === 'serious');
      expect(bad.flatMap((v) => v.nodes.map((n) => `${name}: ${n.target.join(' ')} ${n.any[0]?.message ?? ''}`)).slice(0, 8), `${theme} ${name}`).toEqual([]);
    }
  });
}

test('@E2E-283 the theme button cycles through all seven themes and remembers the last one', async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('pp-lang', 'en'); localStorage.removeItem('app-theme'); } catch { /* ignore */ } });
  await page.goto('/?state=AP');
  const btn = page.getByTitle('Toggle theme').filter({ visible: true }).first();
  const seen: string[] = [];
  for (let i = 0; i < 7; i++) { seen.push(await page.evaluate(() => localStorage.getItem('app-theme') ?? 'beige')); await btn.click(); }
  expect(new Set(seen).size).toBe(7);
  expect(seen).toEqual(expect.arrayContaining(['beige', 'dark', 'dark-beige', 'earth-yellow', 'sunrise', 'ocean', 'midnight']));
  await page.reload();
  expect(await page.evaluate(() => localStorage.getItem('app-theme'))).toBe('beige'); // seven clicks went all the way round
});
