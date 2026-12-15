import { test, expect } from '@playwright/test';
import { API, bearer, seedPerson } from './civic-seed';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openCivic } from './civic-helpers';
import { startServer, type Instance } from './degraded-helpers';

const N = `${API}/notify`;

async function open(page: import('@playwright/test').Page, token: string) {
  await page.addInitScript((t) => { try { localStorage.setItem('pp-lang', 'en'); sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, token);
  await page.goto('/#/notifications/settings');
  await expect(page.locator('.notify-root')).toBeVisible();
}

test.describe('email notification channel (S-184)', () => {
  test('@E2E-197 an email account can switch the email channel on and off; a phone account never sees it', async ({ page, request }) => {
    const email = `e2e.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.org`;
    const rq = await request.post('/api/v1/civic/identity/signup/email/request', { data: { email } });
    const otp = (await rq.json()).dev_otp as string;
    const up = await (await request.post('/api/v1/civic/identity/signup/email/verify', { data: { email, otp, pin: '4821', consent_version: 'v1' } })).json();
    await open(page, up.token);
    const box = page.getByTestId('email-ok');
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await box.click();
    await expect(box).toBeChecked();
    let prefs = await (await request.get(`${N}/prefs`, { headers: bearer(up.token) })).json();
    expect(prefs).toMatchObject({ email_ok: true, has_email: true });
    await box.click();
    await expect(box).not.toBeChecked();
    prefs = await (await request.get(`${N}/prefs`, { headers: bearer(up.token) })).json();
    expect(prefs.email_ok).toBe(false);
  });

  test('@E2E-197 a person with only a phone has no email option and the server refuses to switch it on', async ({ page, request }) => {
    const me = await seedPerson(request);
    await open(page, me.token);
    await expect(page.getByTestId('channels-panel')).toBeVisible();
    await expect(page.getByTestId('email-ok')).toHaveCount(0);
    const r = await request.put(`${N}/prefs`, { headers: bearer(me.token), data: { email_ok: true } });
    expect(r.status()).toBe(400);
  });
});

/** SIMULATED Brevo: a local stand-in for the provider's send endpoint. It keeps every message it is given (the "mailbox") and sends nothing anywhere. */
async function simulatedBrevo(): Promise<{ url: string; mailbox: { to: string; text: string }[]; close: () => Promise<void> }> {
  const mailbox: { to: string; text: string }[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { const j = JSON.parse(body); mailbox.push({ to: j.to?.[0]?.email ?? '', text: String(j.textContent ?? '') }); } catch { /* ignore */ }
      res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"messageId":"simulated"}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as import('node:net').AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/v3/smtp/email`, mailbox, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test.describe('daily mail cap holds across a restart (S-304)', () => {
  test('@E2E-555 a resident signs up by email with a code from the simulated mailbox; with the daily cap spent, and after a server restart, the next sign-up says try again later', async ({ browser }) => {
    test.setTimeout(240_000);
    const brevo = await simulatedBrevo();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev3-e2e-cap-'));
    const env = (): Record<string, string> => ({
      CIVIC_BREVO_API_KEY: 'simulated-key-not-real', CIVIC_BREVO_SENDER_EMAIL: 'noreply@example.test', CIVIC_BREVO_URL: brevo.url, CIVIC_BREVO_DAILY_LIMIT: '1',
      CIVIC_RATE_STORE: 'mysql', CIVIC_SHARED_DB: path.join(dir, 'shared.db'), CIVIC_EXPOSE_DEV_OTP: '0', CIVIC_EXPOSE_DEV_MAIL: '0',
    });
    let server: Instance | undefined;
    const signUpPage = async (url: string) => {
      const ctx = await browser.newContext({ baseURL: url, ...(process.env.E2E_VIDEO === '1' ? { recordVideo: { dir: test.info().outputPath('video'), size: { width: 1280, height: 720 } } } : {}) });
      const page = await ctx.newPage();
      await openCivic(page, 'en');
      await page.getByTestId('civic-signup-btn').click();
      await page.getByTestId('su-type-citizen').click();
      await page.getByTestId('consent-notice-check').check();
      await page.getByTestId('consent-notice-accept').click();
      await page.getByTestId('su-no-phone').click();
      return { ctx, page };
    };
    try {
      server = await startServer(undefined, env());
      const first = await signUpPage(server.url);
      const email = `sim.resident.${Date.now()}@example.org`;
      await first.page.getByTestId('su-email').fill(email);
      await first.page.getByTestId('su-send-email').click();
      await expect(first.page.getByTestId('su-otp')).toBeVisible();
      await expect(first.page.getByTestId('dev-otp')).toHaveCount(0); // the code is not shown on the page: it is in the mailbox
      await expect.poll(() => brevo.mailbox.length).toBe(1);
      expect(brevo.mailbox[0].to).toBe(email);
      const otp = brevo.mailbox[0].text.match(/code: (\d{6})/)![1];
      await first.page.getByTestId('su-otp').fill(otp);
      await first.page.getByTestId('su-otp-next').click();
      await first.page.getByTestId('su-pin').fill('4821');
      await first.page.getByTestId('su-submit').click();
      await first.page.getByTestId('photo-skip').click();
      await expect(first.page.getByTestId('civic-signed-in')).toBeVisible();
      await first.ctx.close();

      // the cap of one is spent: the same server refuses the next
      const second = await signUpPage(server.url);
      await second.page.getByTestId('su-email').fill(`sim.resident.two.${Date.now()}@example.org`);
      await second.page.getByTestId('su-send-email').click();
      await expect(second.page.getByRole('alert')).toContainText(/try again/i);
      await expect(second.page.getByTestId('su-otp')).toHaveCount(0);
      await second.ctx.close();

      // restart: a new process, an empty own counter, the same shared file
      await server.stop();
      server = await startServer(undefined, env());
      const third = await signUpPage(server.url);
      await third.page.getByTestId('su-email').fill(`sim.resident.three.${Date.now()}@example.org`);
      await third.page.getByTestId('su-send-email').click();
      await expect(third.page.getByRole('alert')).toContainText(/try again/i);
      await expect(third.page.getByTestId('su-otp')).toHaveCount(0);
      expect(brevo.mailbox).toHaveLength(1); // nothing more was sent
      await third.ctx.close();
    } finally {
      await server?.stop();
      await brevo.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
