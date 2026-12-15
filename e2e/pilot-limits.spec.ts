import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { freePort, startServer, type Instance } from './degraded-helpers';
import { serverEnv } from './server-env';
import { completeSignUpFromConsent } from './civic-helpers';
import { revealNav } from './helpers';

// S-308: a private server with the pilot switch ON (the shared server has it off). The invitation file holds keyed hashes of SYNTHETIC numbers,
// computed with the dev key the test server falls back to (civic/core DevKeyProvider: hkdf of the fixed dev master, hmac "phone").
const DEV_MASTER = 'civic-insecure-dev-master-key-do-not-use-in-production';
const phoneHash = (e164: string) => crypto.createHmac('sha256', Buffer.from(crypto.hkdfSync('sha256', Buffer.from(DEV_MASTER), Buffer.from('civic-v1'), Buffer.from('purpose:hmac:phone'), 32))).update(e164).digest('hex');

const IN_PILOT = '9876543301';   // SYNTHETIC: invited, mandal A (a pilot mandal)
const ELSEWHERE = '9876543302';  // SYNTHETIC: invited, but mandal Z (not a pilot mandal)
const NO_INVITE = '9876543303';  // SYNTHETIC: never invited

test.describe('pilot limits (switch on)', () => {
  test.describe.configure({ mode: 'serial' });
  let server: Instance;
  let dir = '';

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-pilot-e2e-'));
    const file = path.join(dir, 'invites.txt');
    fs.writeFileSync(file, ['# SYNTHETIC invitations for the browser test', `${phoneHash('+91' + IN_PILOT)} Mandal-A`, `${phoneHash('+91' + ELSEWHERE)} Mandal-Z`, ''].join('\n'));
    const port = await freePort();
    const lexicon = path.join(dir, 'lexicon.json');
    fs.copyFileSync(path.resolve('data/civic/moderation-lexicon.json'), lexicon);
    const env = serverEnv(port, { civicDb: path.join(dir, 'civic.db'), lexicon, countdayDir: path.join(dir, 'countday') }, process.env.E2E_BUILT === '1');
    server = await startServer(port, { ...env, PILOT_LIMITS_ENABLED: '1', PILOT_MANDALS: 'Mandal-A, Mandal-B', PILOT_INVITES_FILE: file });
  });
  test.afterAll(async () => { await server?.stop(); if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  async function openSignup(page: import('@playwright/test').Page, lang: 'en' | 'te') {
    await page.addInitScript((l) => { try { localStorage.setItem('pp-lang', l); } catch { /* ignore */ } }, lang);
    await page.goto(`${server.url}/?state=AP&home=1`);
    await expect(page.getByTestId('state-switcher')).toBeVisible();
    if (!(await page.getByTestId('nav-civic').isVisible())) await revealNav(page);
    await page.getByTestId('nav-civic').click();
    await page.getByTestId('civic-signup-btn').click();
    await page.getByTestId('su-type-citizen').click();
    await expect(page.getByTestId('consent-notice')).toBeVisible();
  }
  async function tryPhone(page: import('@playwright/test').Page, phone: string) {
    await page.getByTestId('consent-notice-check').check();
    await page.getByTestId('consent-notice-accept').click();
    await page.getByTestId('su-phone').fill(phone);
    await page.getByTestId('su-send-otp').click();
  }

  test('@E2E-601 an invited resident in a pilot mandal signs up', async ({ page }) => {
    await openSignup(page, 'en');
    await completeSignUpFromConsent(page, IN_PILOT);
    await expect(page.getByTestId('civic-signed-in')).toBeVisible();
  });

  for (const [label, phone] of [['another mandal', ELSEWHERE], ['no invitation', NO_INVITE]] as const) {
    for (const lang of ['en', 'te'] as const) {
      test(`@E2E-601 a resident in ${label} sees a plain refusal (${lang}) and no code is offered`, async ({ page }) => {
        await openSignup(page, lang);
        await tryPhone(page, phone);
        const err = page.getByTestId('civic-error');
        await expect(err).toBeVisible();
        await expect(err).toContainText(lang === 'en' ? /closed pilot/i : /పైలట్/);
        await expect(page.getByTestId('su-otp')).toHaveCount(0);
        await expect(page.getByTestId('dev-otp')).toHaveCount(0);
      });
    }
  }
});
