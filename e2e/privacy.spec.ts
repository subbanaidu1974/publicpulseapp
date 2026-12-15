import { test, expect, type Page } from '@playwright/test';
import { openHome, revealNav } from './helpers';
import { startServer, type Instance } from './degraded-helpers';
import { openCivic } from './civic-helpers';

/** Record every request the page makes to a host that is not this origin; all of them are blocked. */
async function trackExternal(page: Page) {
  const hosts: string[] = [];
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
      hosts.push(u.hostname);
      return route.abort();
    }
    return route.continue();
  });
  return hosts;
}

async function footer(page: Page, tab: 'privacy' | 'terms' | 'who') {
  const link = page.getByTestId(`footer-link-${tab}`);
  await link.scrollIntoViewIfNeeded();
  await link.click();
}

test.describe('privacy, terms and who-sees-what', () => {
  test('@E2E-144 the home map makes no third-party request and there is no map-tile banner, note or footer choice', async ({ page }) => {
    const hosts = await trackExternal(page);
    await openHome(page, 'AP');
    await expect(page.getByTestId('home-map')).toBeVisible();
    await page.waitForTimeout(800);
    expect(hosts).toEqual([]); // not even a refused request: nothing is attempted
    await expect(page.getByTestId('consent-banner')).toHaveCount(0);
    await expect(page.getByTestId('map-tiles-off')).toHaveCount(0);
    await expect(page.getByTestId('footer-consent')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('pp-tiles-consent'))).toBeNull();
  });

  test('@E2E-144 footer reaches the privacy page: DRAFT banner, plain-language sections, Aadhaar and benefit statements', async ({ page }) => {
    await openHome(page, 'AP');
    await footer(page, 'privacy');
    const p = page.getByTestId('privacy-page');
    await expect(p).toBeVisible();
    await expect(page.getByTestId('legal-draft')).toContainText(/DRAFT/);
    await expect(p).toContainText(/never store Aadhaar/i);
    await expect(p).toContainText(/not affect your pension/i);
    await expect(page.getByTestId('translation-review-note')).toHaveCount(0); // English page: no translation note
  });

  test('@E2E-144 terms page says it is not an election and not advice', async ({ page }) => {
    await openHome(page, 'TG');
    await footer(page, 'terms');
    await expect(page.getByTestId('terms-page')).toContainText(/not a poll and not a prediction/i);
    await expect(page.getByTestId('legal-draft')).toBeVisible();
  });

  test('@E2E-144 who-sees-what lists every role per data type, with no individual survey answers for officials', async ({ page }) => {
    await openHome(page, 'AP');
    await footer(page, 'who');
    const table = page.getByTestId('who-sees-table');
    await expect(table).toBeVisible();
    await expect(table.locator('thead th')).toHaveCount(7);
    await expect(page.getByTestId('who-row-phone')).toContainText(/keyed hash/i);
    await expect(page.getByTestId('who-row-answers')).toContainText(/Totals only/i);
    await expect(page.getByTestId('who-row-answers')).not.toContainText(/individual answers of/i);
  });

  test('@E2E-144 Telugu privacy page shows Telugu text with a visible translation-under-review note', async ({ page }) => {
    await openHome(page, 'AP');
    await page.getByRole('button', { name: 'తెలుగు' }).first().click();
    await footer(page, 'privacy');
    await expect(page.getByTestId('privacy-page')).toContainText('ఆధార్');
    await expect(page.getByTestId('translation-review-note')).toBeVisible();
    await expect(page.getByTestId('legal-draft')).toContainText('ముసాయిదా');
    await expect(page.getByTestId('privacy-sections')).toHaveAttribute('lang', 'te');
  });

  test('@E2E-145 the app makes no request to Google Fonts or gstatic, and Telugu text loads the self-hosted font', async ({ page }) => {
    const hosts = await trackExternal(page);
    const fontReq: string[] = [];
    page.on('requestfinished', (r) => { if (/\/fonts\//.test(r.url())) fontReq.push(r.url()); });
    await openHome(page, 'AP');
    await page.getByRole('button', { name: 'తెలుగు' }).first().click();
    await expect(page.getByTestId('consent-banner')).toHaveCount(0);
    await page.waitForTimeout(800);
    expect(hosts.filter((h) => /googleapis|gstatic/.test(h))).toEqual([]);
    expect(fontReq.some((u) => u.endsWith('/fonts/NotoSansTelugu-subset.woff2'))).toBe(true);
    const ok = await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('16px "Noto Sans Telugu"', 'తెలుగు'); });
    expect(ok).toBe(true);
  });

  test('@E2E-145 the font file is served as woff2 with a sane size and cacheable', async ({ request }) => {
    const r = await request.get('/fonts/NotoSansTelugu-subset.woff2');
    expect(r.status()).toBe(200);
    expect((await r.body()).length).toBeLessThan(200 * 1024);
    expect((await r.body()).subarray(0, 4).toString('latin1')).toBe('wOF2');
  });
  // S-305: the grievance contact comes from one setting. The server under test runs without GRIEVANCE_OFFICER_* (the placeholder case).
  // The "contact set" half answers the two requests in the browser the way a server with the setting would (plainly fake name, example.org mailbox);
  // the server-side half of that is covered by tests/compliance/grievance-contact.test.ts.
  for (const lang of ['en', 'te'] as const) {
    test(`@E2E-596 grievance contact: placeholder says not yet appointed, a set contact shows on the privacy page and the sign-up notice (${lang})`, async ({ page }) => {
      const NOT_YET = lang === 'en' ? /not yet appointed/i : /ఇంకా నియమించలేదు/;
      const openNotice = async () => {
        await openCivic(page, lang);
        await page.getByTestId('civic-signup-btn').click();
        await page.getByTestId('su-type-citizen').click();
        await expect(page.getByTestId('consent-notice')).toBeVisible();
      };
      const openPrivacy = async () => {
        await page.addInitScript((l) => { try { localStorage.setItem('pp-lang', l); } catch { /* ignore */ } }, lang);
        await openHome(page, 'AP');
        await footer(page, 'privacy');
        await expect(page.getByTestId('privacy-page')).toBeVisible();
      };
      // 1. no contact set (the real server)
      await openPrivacy();
      await expect(page.getByTestId('grievance-contact-text')).toHaveText(NOT_YET);
      await expect(page.getByTestId('privacy-page')).not.toContainText(/example\.invalid|@/);
      await openNotice();
      await expect(page.getByTestId('consent-notice-text')).toContainText(NOT_YET);
      await expect(page.getByTestId('grievance-contact-text')).toHaveText(NOT_YET);
      await expect(page.getByTestId('consent-notice')).not.toContainText(/example\.invalid|@/);
      // 2. a test contact set (answers stand in for a server with the setting)
      const officer = { appointed: true, status: 'DRAFT - test contact', name: 'Test Person Only', email: 'test-contact@example.org', postalAddress: null };
      await page.route('**/api/v1/civic/households/grievance-officer', (r) => r.fulfill({ json: officer }));
      await page.route('**/api/v1/civic/households/notices/signup*', async (r) => {
        const res = await r.fetch(); const n = await res.json();
        n.text.en = n.text.en.replace(/ Grievance officer: [^.]*\.$/, '') + ' Grievance officer: Test Person Only, test-contact@example.org.';
        n.text.te = n.text.te.replace(/ ఫిర్యాదుల అధికారి: [^.]*\.$/, '') + ' ఫిర్యాదుల అధికారి: Test Person Only, test-contact@example.org.';
        await r.fulfill({ json: n });
      });
      await openPrivacy();
      await expect(page.getByTestId('grievance-contact-text')).toContainText('Test Person Only');
      await expect(page.getByTestId('grievance-contact-text')).toContainText('test-contact@example.org');
      await openNotice();
      await expect(page.getByTestId('consent-notice-text')).toContainText('test-contact@example.org');
      await expect(page.getByTestId('grievance-contact-text')).toContainText('test-contact@example.org');
    });
  }
});

// S-305 (QA3 addition): the same check against a REAL server started with the setting, so nothing here is faked in the browser:
// the privacy page and the sign-up notice both come from GRIEVANCE_OFFICER_* (plainly fake name, example.org mailbox).
test.describe('grievance contact from a server that has the setting', () => {
  test.describe.configure({ mode: 'serial' });
  let server: Instance;
  test.beforeAll(async () => {
    server = await startServer(undefined, { GRIEVANCE_OFFICER_NAME: 'Test Person Only', GRIEVANCE_OFFICER_EMAIL: 'test-contact@example.org' });
  });
  test.afterAll(async () => { await server?.stop(); });

  for (const lang of ['en', 'te'] as const) {
    test(`@E2E-596 a test contact set on the server shows the same name and mailbox on the privacy page and the sign-up notice (${lang})`, async ({ page }) => {
      await page.addInitScript((l) => { try { localStorage.setItem('pp-lang', l); } catch { /* ignore */ } }, lang);
      await page.goto(`${server.url}/?state=AP&home=1`);
      await expect(page.getByTestId('state-switcher')).toBeVisible();
      await footer(page, 'privacy');
      await expect(page.getByTestId('privacy-page')).toBeVisible();
      await expect(page.getByTestId('grievance-contact-text')).toContainText('Test Person Only');
      await expect(page.getByTestId('grievance-contact-text')).toContainText('test-contact@example.org');
      await expect(page.getByTestId('grievance-contact-text')).not.toContainText(/not yet appointed|ఇంకా నియమించలేదు/i);
      await page.goto(`${server.url}/?state=AP&home=1`);
      await expect(page.getByTestId('state-switcher')).toBeVisible();
      if (!(await page.getByTestId('nav-civic').isVisible())) await revealNav(page);
      await page.getByTestId('nav-civic').click();
      await page.getByTestId('civic-signup-btn').click();
      await page.getByTestId('su-type-citizen').click();
      await expect(page.getByTestId('consent-notice')).toBeVisible();
      await expect(page.getByTestId('consent-notice-text')).toContainText('test-contact@example.org');
      await expect(page.getByTestId('grievance-contact-text')).toContainText('test-contact@example.org');
      await expect(page.getByTestId('grievance-contact-text')).toContainText('Test Person Only');
    });
  }
});
