/**
 * Panchayat browsing (S-214 to S-218) on the sample unit file the test server loads for Telangana (invented numbers, labelled as such).
 * Andhra Pradesh has no unit file, so it shows the "not loaded" state on the same server.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

const PAGE = '/?state=TG#/analytics/panchayat';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function seriousViolations(page: Page, testId: string) {
  await expect(page.getByTestId(testId)).toBeVisible();
  // From the top of the page, so the sticky navigation bar is not lying across whatever was scrolled to by the last click.
  await page.evaluate(() => window.scrollTo(0, 0));
  const r = await new AxeBuilder({ page }).include(`[data-testid=${testId}]`).withTags(TAGS).analyze();
  return r.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(' ')} (${n.failureSummary})`).join(' | ')}`);
}

/** Only when a video is being recorded (E2E_VIDEO=1): stay on what was just checked, scrolled into view, so the recording shows it. */
const dwell = async (page: Page, what?: Locator, ms = 2500) => { if (process.env.E2E_VIDEO !== '1') return; await what?.scrollIntoViewIfNeeded(); await page.waitForTimeout(ms); };

const group = (page: Page, key: string) => page.locator(`[data-testid=panchayat-group][data-key="${key}"]`);
const openGroup = (page: Page, key: string) => group(page, key).getByTestId('panchayat-open').click();

/** Press Tab until the element has the focus: proves it can be reached without a pointer. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('the element was not reached with the Tab key');
}

test.describe('panchayat pages on sample data (S-214 to S-218)', () => {
  test('@E2E-389 drill-down keeps the view in the address: it can be shared, reloaded and stepped back through', async ({ page, context }) => {
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-fixture')).toBeVisible();
    await openGroup(page, 'Adilabad');
    await expect(page).toHaveURL(/district=Adilabad/);
    await openGroup(page, 'Tamsi');
    await expect(page).toHaveURL(/mandal=Tamsi/);
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    const rows = await page.getByTestId('panchayat-unit').count();

    const shared = await context.newPage();
    await shared.goto(page.url());
    await expect(shared.getByTestId('panchayat-crumbs')).toContainText('Tamsi');
    await expect(shared.getByTestId('panchayat-unit')).toHaveCount(rows);
    await shared.close();

    await page.goBack();
    await expect(group(page, 'Tamsi')).toBeVisible();
    await expect(page.getByTestId('panchayat-unit')).toHaveCount(0);
    await page.goBack();
    await expect(group(page, 'Adilabad')).toBeVisible();
    await page.goForward();
    await expect(group(page, 'Tamsi')).toBeVisible();

    await page.getByTestId('panchayat-search').fill('Sample New Village');
    await expect(page.getByTestId('panchayat-unit')).toHaveCount(1);
    await expect(page).toHaveURL(/q=Sample\+New\+Village/);
    await page.reload();
    await expect(page.getByTestId('panchayat-search')).toHaveValue('Sample New Village');
    await expect(page.getByTestId('panchayat-unit')).toHaveCount(1);
  });

  test('@E2E-389 an address naming an election that does not exist can be reset', async ({ page }) => {
    await page.goto(`${PAGE}?election=gone&st=TG`);
    await expect(page.getByTestId('panchayat-browse')).toContainText(/could not be shown/);
    await page.getByTestId('panchayat-reset').click();
    await expect(group(page, 'Adilabad')).toBeVisible();
  });

  test('@E2E-390 comparison by reservation shows each cycle with its source and changes; winners are counted only where backing is stated', async ({ page }) => {
    await page.goto(PAGE);
    const trend = page.locator('[data-testid=panchayat-trend][data-level=gp]');
    await expect(trend.locator('[data-testid=panchayat-reservation-row][data-year="2025"][data-category=SC]')).toBeVisible();
    await expect(trend.locator('[data-testid=panchayat-reservation-row][data-year="2019"][data-category=none]')).toContainText('Not stated');
    const cycles = trend.getByTestId('panchayat-cycle');
    await expect(cycles).toHaveCount(2);
    for (const c of await cycles.all()) await expect(c.getByTestId('panchayat-row-source')).toContainText(/SAMPLE DATA FOR TESTS/);
    await expect(cycles.nth(1).getByTestId('panchayat-changes')).toContainText(/2 unit\(s\) not found in the earlier cycle/);
    await dwell(page, trend);
    const counts = page.getByTestId('panchayat-party-counts');
    await expect(counts).toHaveAttribute('data-basis', 'backed');
    await expect(counts).toContainText(/officially non-party/);
    const names = await counts.getByTestId('panchayat-party-row').locator('th').allInnerTexts();
    expect(names).toEqual(['Sample Party A', 'Sample Party B']);
    await expect(counts.getByTestId('panchayat-party-notstated')).toHaveText('No party stated for 2 of 14 units.');
    await dwell(page, counts);
  });

  test('@E2E-391 the pager moves through a long list and keeps the page in the address', async ({ page }) => {
    // The sample file is small, so the page numbers are added to the real answer here; the paging itself is tested against the API.
    await page.route('**/api/v1/analytics/panchayat/TG/units*', async (route) => {
      const asked = Number(new URL(route.request().url()).searchParams.get('page') ?? '1');
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), page: asked, pages: 3 } });
    });
    await page.goto(`${PAGE}?district=Adilabad&mandal=Tamsi&st=TG`);
    await expect(page.getByTestId('panchayat-page-of')).toHaveText('Page 1 of 3');
    await expect(page.getByTestId('panchayat-prev')).toBeDisabled();
    await page.getByTestId('panchayat-next').click();
    await expect(page.getByTestId('panchayat-page-of')).toHaveText('Page 2 of 3');
    await expect(page).toHaveURL(/page=2/);
    await page.getByTestId('panchayat-prev').click();
    await expect(page).not.toHaveURL(/page=/);
    // let the in-flight route.fetch()/res.json() finish so the body is not disposed when the test ends
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('@E2E-392 the whole path works with the keyboard alone', async ({ page }) => {
    await page.goto(PAGE);
    await expect(group(page, 'Adilabad')).toBeVisible();
    await page.getByTestId('panchayat-election').focus();
    await tabTo(page, page.getByTestId('panchayat-search'));
    await tabTo(page, group(page, 'Adilabad').getByTestId('panchayat-open'));
    await page.keyboard.press('Enter');
    await expect(group(page, 'Tamsi')).toBeVisible();
    await page.getByTestId('panchayat-search').focus();
    await tabTo(page, group(page, 'Tamsi').getByTestId('panchayat-open'));
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    await page.getByTestId('panchayat-search').focus();
    await tabTo(page, page.getByTestId('panchayat-crumbs').getByRole('button').first());
    await page.keyboard.press('Enter');
    await expect(group(page, 'Adilabad')).toBeVisible();
    await page.getByTestId('panchayat-search').focus();
    await page.keyboard.type('Sample New');
    await expect(page.getByTestId('panchayat-unit')).toHaveCount(1);
  });

  test('@E2E-393 no serious accessibility violations: districts, a panchayat list, the empty state, in English and Telugu', async ({ page }) => {
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-trends')).toBeVisible();
    expect(await seriousViolations(page, 'panchayat-page')).toEqual([]);
    await openGroup(page, 'Adilabad');
    await openGroup(page, 'Tamsi');
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    expect(await seriousViolations(page, 'panchayat-page')).toEqual([]);
    await page.goto('/?state=AP#/analytics/panchayat');
    await expect(page.getByTestId('panchayat-browse-empty')).toContainText(/not loaded yet/);
    expect(await seriousViolations(page, 'panchayat-page')).toEqual([]);
    await page.addInitScript(() => { try { localStorage.setItem('pp-lang', 'te'); } catch { /* ignore */ } });
    await page.goto(PAGE);
    await page.reload();
    await expect(page.getByTestId('panchayat-party-counts')).toContainText(/[ఀ-౿]/);
    expect(await seriousViolations(page, 'panchayat-page')).toEqual([]);
  });

  test('@E2E-393 at 375 px the page does not scroll sideways at any level', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-trends')).toBeVisible();
    await fits();
    await openGroup(page, 'Adilabad');
    await openGroup(page, 'Tamsi');
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    await fits();
    await page.goto('/?state=TG#/constituency/TG/8');
    await page.getByTestId('profile-panchayat-mandal').filter({ has: page.locator('summary', { hasText: 'Tamsi' }) }).locator('summary').click();
    await fits();
  });

  test('@E2E-394 a constituency page lists its mandals and panchayats, with loaded results only where a row matched', async ({ page }) => {
    await page.goto('/?state=TG#/constituency/TG/8');
    const section = page.getByTestId('profile-panchayats');
    await expect(section.getByTestId('profile-panchayat-fixture')).toContainText(/SAMPLE DATA/);
    await expect(section.getByTestId('profile-panchayat-status')).toContainText('2025');
    const tamsi = section.getByTestId('profile-panchayat-mandal').filter({ has: page.locator('summary', { hasText: 'Tamsi' }) });
    await tamsi.locator('summary').click();
    await expect(tamsi.locator('[data-testid=profile-panchayat][data-loaded=true]').first()).toContainText(/SAMPLE WINNER/);
    await expect(tamsi.locator('[data-testid=profile-panchayat][data-loaded=false]').first()).toContainText('not loaded');
    await expect(section.getByTestId('profile-panchayat-without')).toHaveCount(0); // every panchayat now has a mandal
    expect(await seriousViolations(page, 'profile-panchayats')).toEqual([]);
    await section.getByTestId('profile-panchayat-browse').click();
    await expect(page.getByTestId('panchayat-page')).toBeVisible();
  });

  test('@E2E-394 a mandal shared between two seats is marked on both, and a state without a file says not loaded', async ({ page }) => {
    for (const [seat, other] of [[112, 113], [113, 112]]) {
      await page.goto(`/?state=TG#/constituency/TG/${seat}`);
      const mandal = page.locator('[data-testid=profile-panchayat-mandal][data-code="4757"]');
      await expect(mandal).toHaveAttribute('data-shared', 'true');
      await mandal.locator('summary').click();
      await expect(mandal.getByTestId('profile-panchayat-shared')).toContainText(`#${other}`);
    }
    await page.goto('/?state=AP#/constituency/AP/1');
    const section = page.getByTestId('profile-panchayats');
    await expect(section.getByTestId('profile-panchayat-status')).toContainText(/not loaded yet/);
    await expect(section.getByTestId('profile-panchayat-fixture')).toHaveCount(0);
    await expect(section.locator('[data-testid=profile-panchayat][data-loaded=true]')).toHaveCount(0);
  });

  test('@E2E-586 the whole section by keyboard only, then in Telugu at phone width, then the "not loaded" state (sample data)', async ({ page }) => {
    // 1. Keyboard only, in English: no mouse click after the page has loaded.
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-fixture')).toBeVisible();
    await expect(group(page, 'Adilabad')).toBeVisible();
    await page.getByTestId('panchayat-election').focus();
    await tabTo(page, group(page, 'Adilabad').getByTestId('panchayat-open'));
    await page.keyboard.press('Enter');
    await expect(group(page, 'Tamsi')).toBeVisible();
    await page.getByTestId('panchayat-search').focus();
    await tabTo(page, group(page, 'Tamsi').getByTestId('panchayat-open'));
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    await page.getByTestId('panchayat-search').focus();
    await page.keyboard.type('Sample New');
    await expect(page.getByTestId('panchayat-unit')).toHaveCount(1);
    // 2. Telugu at phone width: the page says it is sample data, does not scroll sideways, and is still reachable by keyboard.
    await page.addInitScript(() => { try { localStorage.setItem('pp-lang', 'te'); } catch { /* ignore */ } });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(PAGE);
    await page.reload();
    await expect(page.getByTestId('panchayat-fixture')).toBeVisible();
    await expect(page.getByTestId('panchayat-party-counts')).toContainText(/[\u0C00-\u0C7F]/);
    await tabTo(page, group(page, 'Adilabad').getByTestId('panchayat-open'));
    await page.keyboard.press('Enter');
    await expect(group(page, 'Tamsi')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    // 3. The not-loaded state: Andhra Pradesh has no unit file on this server.
    await page.goto('/?state=AP#/analytics/panchayat');
    await expect(page.getByTestId('panchayat-browse-empty')).toBeVisible();
    await expect(page.getByTestId('panchayat-fixture')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });

  test('@E2E-586 focus follows a drill-down, and the number of matches is announced without moving focus (sample data)', async ({ page }) => {
    await page.goto(PAGE);
    const results = page.getByTestId('panchayat-results');
    const announce = page.getByTestId('panchayat-announce');
    await openGroup(page, 'Adilabad');
    await expect(results).toBeFocused();
    await expect(results).toHaveAttribute('aria-label', 'Adilabad');
    await expect(announce).toContainText('Adilabad: Mandal');
    await openGroup(page, 'Tamsi');
    await expect(results).toBeFocused();
    await expect(announce).toContainText(/Adilabad, Tamsi: Showing \d+ of \d+/);
    await page.getByTestId('panchayat-crumbs').getByRole('button').first().click();
    await expect(results).toBeFocused();
    const search = page.getByTestId('panchayat-search');
    await search.focus();
    await page.keyboard.type('Sample New');
    await expect(announce).toContainText('Showing 1 of 1');
    await expect(search).toBeFocused();
  });

  test('@E2E-586 in Telugu the page is marked Telugu and the English server notes are marked English', async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem('pp-lang', 'te'); } catch { /* ignore */ } });
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-party-counts')).toContainText(/[\u0C00-\u0C7F]/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'te');
    await expect(page.getByTestId('panchayat-notes')).toHaveAttribute('lang', 'en');
  });

  // The rest of docs/PANCHAYAT_SCREEN_READER_CHECKSHEET.md, as far as a browser can check it: names, roles and states a screen reader is given.
  // It cannot check what a voice says, or whether a Telugu voice is installed.
  test('@E2E-586 check sheet: the breadcrumb is navigation and marks the current level (sample data)', async ({ page }) => {
    await page.goto(PAGE);
    const crumbs = page.getByRole('navigation', { name: 'Where you are' });
    const current = crumbs.locator('[aria-current=page]');
    await expect(current).toHaveText('All districts');
    await openGroup(page, 'Adilabad');
    await expect(current).toHaveText('Adilabad');
    await openGroup(page, 'Tamsi');
    await expect(current).toHaveText('Tamsi');
    await crumbs.getByRole('button', { name: 'Adilabad' }).click();
    await expect(current).toHaveText('Adilabad');
    await expect(group(page, 'Tamsi')).toBeVisible();
  });

  test('@E2E-586 check sheet: a unit row reads its name and reservation, and a blank is not read as zero (sample data)', async ({ page }) => {
    await page.goto(`${PAGE}?district=Adilabad&mandal=Tamsi&st=TG`);
    const table = page.getByRole('table', { name: 'Panchayat', exact: true });
    for (const name of ['Panchayat', 'Mandal', 'Posts']) await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible();
    for (const row of await page.getByTestId('panchayat-unit').all()) {
      await expect(row.getByRole('rowheader')).not.toBeEmpty();
      for (const cell of await row.getByRole('cell').all()) await expect(cell).not.toBeEmpty(); // a blank is said in words
    }
  });

  test('@E2E-586 check sheet: the pager says the page and the total, and each button says where it goes (sample data)', async ({ page }) => {
    await page.route('**/api/v1/analytics/panchayat/TG/units*', async (route) => {
      const asked = Number(new URL(route.request().url()).searchParams.get('page') ?? '1');
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), page: asked, pages: 3 } });
    });
    await page.goto(`${PAGE}?district=Adilabad&mandal=Tamsi&st=TG`);
    const pager = page.getByRole('navigation', { name: 'Pages' });
    await pager.getByRole('button', { name: 'Next page: Page 2 of 3' }).click();
    await expect(page.getByTestId('panchayat-announce')).toContainText('Page 2 of 3');
    await expect(pager.getByRole('button', { name: 'Next page: Page 3 of 3' })).toBeVisible();
    await pager.getByRole('button', { name: 'Previous page: Page 1 of 3' }).click();
    await expect(page.getByTestId('panchayat-announce')).toContainText('Page 1 of 3');
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('@E2E-586 check sheet: every keyboard stop in the section has a name (sample data)', async ({ page }) => {
    await page.goto(PAGE);
    await expect(page.getByTestId('panchayat-trends')).toBeVisible();
    await expect(page.getByTestId('panchayat-party-counts')).toBeVisible();
    const unnamed = await page.getByTestId('panchayat-page').locator('[tabindex="0"]').evaluateAll((els) =>
      els.filter((e) => !e.getAttribute('role') || !e.getAttribute('aria-label')).map((e) => e.outerHTML.slice(0, 80)));
    expect(unnamed).toEqual([]);
  });

  test('@E2E-586 check sheet: Andhra Pradesh says in words that nothing is loaded, with no result table', async ({ page }) => {
    await page.goto('/?state=AP#/analytics/panchayat');
    await expect(page.getByTestId('panchayat-browse-empty')).toContainText(/not loaded yet/);
    for (const id of ['panchayat-units', 'panchayat-groups', 'panchayat-party-counts', 'panchayat-trends']) await expect(page.getByTestId(id)).toHaveCount(0);
  });

  test('@E2E-586 check sheet: a list at 375 px with text at 200 percent does not scroll the page sideways (sample data)', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${PAGE}?district=Adilabad&mandal=Tamsi&st=TG`);
    await expect(page.getByTestId('panchayat-unit').first()).toBeVisible();
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    const menu = (await page.locator('#mobile-menu-toggle').boundingBox())!;
    expect(menu.x + menu.width, 'the menu button stays on screen').toBeLessThanOrEqual(375);
  });
});
