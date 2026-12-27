import crypto from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { openCivic } from './civic-helpers';

/**
 * Real-server helpers for the issues / consoles specs. People are created through the test-only seeding route
 * (POST /api/v1/civic/e2e/person, mounted only when CIVIC_E2E_SEED=1 and NODE_ENV is not production), which grants REAL core roles,
 * so every console call below goes through the normal authorisation path. Nothing here fakes a response.
 */
export const API = '/api/v1/civic';
export interface Seeded { token: string; personId: string }
export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
// Letters only (hex with the digits mapped to g-p): these tokens are pasted into report text, and the moderation filter holds text with a
// 10-digit mobile-like or 12-digit run (it also joins digits split by spaces), which hid ~3% of seeded reports and made feed counts flaky.
export const uniq = () => crypto.randomBytes(5).toString('hex').replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));

export async function seedPerson(request: APIRequestContext, roles: { role: string; jurisdiction?: string }[] = []): Promise<Seeded> {
  const r = await request.post(`${API}/e2e/person`, { data: { roles } });
  expect(r.status(), 'seed route missing: start the server with CIVIC_E2E_SEED=1 (playwright.config.ts does)').toBe(201);
  const j = await r.json();
  return { token: j.token, personId: j.person_id };
}

export interface VillageHit { lgd: string; name: string }
/** First real village matching any of the queries (geo data is real, so names are tried in order). */
export async function findVillage(request: APIRequestContext, ...queries: string[]): Promise<VillageHit> {
  for (const q of queries) {
    const r = await request.get(`${API}/geo/search?q=${encodeURIComponent(q)}`);
    const hit = (await r.json()).results?.[0];
    if (hit?.village?.lgd) return { lgd: hit.village.lgd, name: hit.village.name_en };
  }
  throw new Error(`no village found for ${queries.join(', ')}`);
}

export async function report(request: APIRequestContext, token: string, b: { category?: string; text: string; village: string; photoRef?: string }) {
  const r = await request.post(`${API}/issues`, { headers: bearer(token), data: { category: b.category ?? 'water', village_lgd: b.village, description_en: b.text, photo_ref: b.photoRef } });
  expect(r.ok(), await r.text()).toBe(true);
  return (await r.json()) as { id: string; held?: boolean; merged?: boolean };
}

/** Text that cannot be merged into another report (the server dedupes similar reports in the same village and category). */
export const freshText = (tag: string) => `${tag} ${uniq()} ${uniq()} ${uniq()} pump leaking`;

export async function openCivicAs(page: Page, token: string, lang: 'en' | 'te' = 'en') {
  await page.addInitScript((t) => { try { sessionStorage.setItem('civic-token', t); } catch { /* ignore */ } }, token);
  await openCivic(page, lang);
  await expect(page.getByTestId('civic-signed-in')).toBeVisible();
}

// ---- TOTP (RFC 6238, SHA1, 6 digits, 30 s). The server accepts +/-1 step and a strictly increasing counter, so codes are single-use. ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32(s: string): Buffer {
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of s.toUpperCase().replace(/=+$/, '')) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest(); const o = h[h.length - 1] & 0xf;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0');
}
export class Totp {
  private last = 0;
  constructor(private secret: string) {}
  /** The next unused code: the smallest counter above the last one that the server still accepts (waits for the clock when all three are used). */
  async next(): Promise<string> {
    for (;;) {
      const now = Math.floor(Date.now() / 30_000);
      const c = Math.max(this.last + 1, now - 1);
      if (c <= now + 1) { this.last = c; return hotp(b32(this.secret), c); }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Enrol and confirm TOTP for an admin through the API; returns the generator. */
export async function enrolAdmin(request: APIRequestContext, token: string): Promise<Totp> {
  const e = await request.post(`${API}/admin/mfa/enrol`, { headers: bearer(token), data: {} });
  expect(e.status()).toBe(201);
  const totp = new Totp((await e.json()).secret);
  const v = await request.post(`${API}/admin/mfa/confirm`, { headers: bearer(token), data: { code: await totp.next() } });
  expect(v.ok(), await v.text()).toBe(true);
  return totp;
}

/**
 * One authenticator code covers an admin's content actions for 15 minutes on that session (S-277). Enrols the admin and spends a code on a
 * request that changes nothing, so the calls and the pages that use this token can act without typing one.
 */
export async function stepUpAdmin(request: APIRequestContext, token: string): Promise<Totp> {
  const totp = await enrolAdmin(request, token);
  const r = await request.post(`${API}/broadcast/admin/none/close`, { headers: { ...bearer(token), 'x-totp-code': await totp.next() }, data: {} });
  expect(r.status(), await r.text()).toBe(404); // past the code check: there is no such poll
  return totp;
}

/** A new admin whose session is already past the code check (stepUpAdmin). The demo admin has no authenticator, so specs that change content use this. */
export async function seedAdmin(request: APIRequestContext): Promise<Seeded> {
  const a = await seedPerson(request, [{ role: 'admin' }]);
  await stepUpAdmin(request, a.token);
  return a;
}

/**
 * Fault injection only: the few cases a real server cannot be made to produce on demand (a scanner outage, a corrupt audit chain, a 5xx).
 * Everything else in these specs hits the real routes.
 */
export const FAULT = '**/api/v1/civic';
