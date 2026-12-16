import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { completeSignUpFromConsent, openCivic, openCivicSignedIn } from './civic-helpers';
import { startServer, type Instance } from './degraded-helpers';
import { startMockSmsServer } from '../server/civic/providers/mock/smsServer';
import { SMS_REGISTER } from '../server/civic/providers/smsRegister';

test.describe('civic sign-up', () => {
  test('@E2E-54 notice and consent shown (Telugu and English) before any data is entered, version sent, grievance contact visible', async ({ page }) => {
    await openCivic(page, 'te');
    await page.getByTestId('civic-signup-btn').click();
    await page.getByTestId('su-type-citizen').click(); // sign-up now starts by asking who is signing up
    await expect(page.getByTestId('consent-notice')).toBeVisible();
    await expect(page.getByTestId('consent-notice-text')).toContainText(/[ఀ-౿]/);
    await expect(page.getByTestId('grievance-contact')).toBeVisible();
    // No phone field before consent is accepted.
    await expect(page.getByTestId('su-phone')).toHaveCount(0);
    await expect(page.getByTestId('consent-notice-accept')).toBeDisabled();

    await page.getByTestId('lang-toggle').click();
    await expect(page.getByTestId('consent-notice-text')).toContainText(/WHAT:/);

    const verify = page.waitForRequest((r) => r.url().includes('/identity/signup/verify'));
    await completeSignUpFromConsent(page);
    const body = (await verify).postDataJSON();
    expect(body.consent_version).toMatch(/^v\d+/);
  });

  test('@E2E-54 signed-in citizen can report an issue and see it in the feed', async ({ page, request }) => {
    await openCivicSignedIn(page, request);
    await page.getByTestId('cat-water').check();
    await page.getByTestId('ir-text').fill('Hand pump not working near the school');
    await page.getByTestId('ir-village').fill('Kolluru');
    await page.getByTestId('village-option').first().click();
    await page.getByTestId('ir-submit').click();
    await expect(page.getByTestId('ir-sent')).toBeVisible();
    await page.getByTestId('civic-tab-mine').click();
    await expect(page.getByTestId('issue-item').first()).toBeVisible();
  });
});

test.describe('SMS sign-up through the strict simulator (S-172)', () => {
  test('@E2E-566 a resident signs up with a phone number; the code arrives in the strict simulator inbox as a registered text; entering it reaches the app (SIMULATED gateway, no real SMS)', async ({ browser }) => {
    test.setTimeout(240_000);
    // SIMULATED DLT ids: invented here, they stand for nothing the regulator issued
    const dlt = SMS_REGISTER.map((r) => ({ id: r.id, dltTemplateId: `SIMULATED-DLT-${r.id}`, body: r.body, language: r.language, category: r.category }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev3-e2e-sms-'));
    const templatesFile = path.join(dir, 'templates.json');
    fs.writeFileSync(templatesFile, JSON.stringify(dlt));
    const sim = await startMockSmsServer('simulated-sms-secret', { templates: dlt.map((t) => ({ ...t, senderId: 'PPULSE' })), senderIds: ['PPULSE'] });
    let server: Instance | undefined;
    try {
      server = await startServer(undefined, {
        CIVIC_SMS_URL: sim.url, CIVIC_SMS_SECRET: sim.secret, CIVIC_SMS_SENDER_ID: 'PPULSE', CIVIC_SMS_TEMPLATES_FILE: templatesFile,
        CIVIC_EXPOSE_DEV_OTP: '0', CIVIC_EXPOSE_DEV_MAIL: '0',
      });
      const ctx = await browser.newContext({ baseURL: server.url, ...(process.env.E2E_VIDEO === '1' ? { recordVideo: { dir: test.info().outputPath('video'), size: { width: 1280, height: 720 } } } : {}) });
      const page = await ctx.newPage();
      await openCivic(page, 'en');
      await page.getByTestId('civic-signup-btn').click();
      await page.getByTestId('su-type-citizen').click();
      await page.getByTestId('consent-notice-check').check();
      await page.getByTestId('consent-notice-accept').click();
      const phone = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
      await page.getByTestId('su-phone').fill(phone);
      await page.getByTestId('su-send-otp').click();
      await expect(page.getByTestId('su-otp')).toBeVisible();
      await expect(page.getByTestId('dev-otp')).toHaveCount(0); // the code is not on the page: it is in the simulator inbox
      await expect.poll(() => sim.received.length).toBe(1);
      const sms = sim.received[0];
      expect(sms.templateId).toBe('otp');
      expect(sms.dltTemplateId).toBe('SIMULATED-DLT-otp');
      expect(sms.senderId).toBe('PPULSE');
      expect(sim.rejected).toEqual([]);
      const otp = sms.text.match(/code: (\d{6})/)![1];
      await page.getByTestId('su-otp').fill(otp);
      await page.getByTestId('su-otp-next').click();
      await page.getByTestId('su-pin').fill('4821');
      await page.getByTestId('su-submit').click();
      await page.getByTestId('photo-skip').click();
      await expect(page.getByTestId('civic-signed-in')).toBeVisible();
      await ctx.close();
    } finally {
      await server?.stop();
      await sim.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
