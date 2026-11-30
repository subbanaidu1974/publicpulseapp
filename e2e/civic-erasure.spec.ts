import { test, expect } from '@playwright/test';
import { API, bearer, seedPerson } from './civic-seed';

const ID = `${API}/identity`;

/**
 * S-250 / S-251 against the real server: account deletion (DELETE /me, the PIN is the proof) and the background jobs that purge expired data.
 * There is no screen for deleting an account yet, so these go through the real HTTP routes the screen would call, not a page.
 * The seeding route gives each person the PIN 4821 and returns the phone.
 */
const seed = async (request: Parameters<typeof seedPerson>[0]) => {
  const r = await request.post(`${API}/e2e/person`, { data: { roles: [] } });
  expect(r.status()).toBe(201);
  return (await r.json()) as { person_id: string; phone: string; pin: string; token: string };
};

test.describe('account deletion and the purge jobs (S-250, S-251)', () => {
  test('@E2E-277 a wrong PIN deletes nothing; the right PIN deletes the account, signs the person out and the phone can no longer sign in', async ({ request }) => {
    const p = await seed(request);
    expect((await request.get(`${ID}/me`, { headers: bearer(p.token) })).status()).toBe(200);
    const wrong = await request.delete(`${ID}/me`, { headers: bearer(p.token), data: { pin: '0000' } });
    expect(wrong.status()).toBe(401);
    expect((await request.get(`${ID}/me`, { headers: bearer(p.token) })).status()).toBe(200); // still there
    const none = await request.delete(`${ID}/me`, { headers: bearer(p.token), data: {} });
    expect(none.status()).toBe(401);

    const ok = await request.delete(`${ID}/me`, { headers: bearer(p.token), data: { pin: p.pin } });
    expect(ok.status()).toBe(200);
    expect((await ok.json()).deleted).toBe(true);
    expect((await request.get(`${ID}/me`, { headers: bearer(p.token) })).status()).toBe(401); // the session is gone
    expect((await request.post(`${ID}/login`, { data: { phone: '+91' + p.phone, pin: p.pin } })).status()).toBe(401); // and so is the account
    expect((await request.delete(`${ID}/me`, { headers: bearer(p.token), data: { pin: p.pin } })).status()).toBe(401); // a second delete does nothing
  });

  test('@E2E-277 deleting one account leaves other people signed in', async ({ request }) => {
    const a = await seed(request), b = await seed(request);
    expect((await request.delete(`${ID}/me`, { headers: bearer(a.token), data: { pin: a.pin } })).status()).toBe(200);
    expect((await request.get(`${ID}/me`, { headers: bearer(b.token) })).status()).toBe(200);
  });

  test('@E2E-277 the purge jobs are registered, and none of them has recorded an error', async ({ request }) => {
    const admin = await seedPerson(request, [{ role: 'admin' }]);
    const r = await request.get(`${API}/ops/jobs`, { headers: bearer(admin.token) });
    expect(r.status()).toBe(200);
    const j = await r.json() as { started: boolean; jobs: { name: string; lastOk: boolean | null; lastError: string | null }[] };
    // the jobs run on timers; a server started for tests may not have run one yet, so only a recorded failure is a fault
    for (const x of j.jobs) expect(x.lastError, `job ${x.name}`).toBeNull();
    if (j.started) for (const n of ['purgeExpired', 'purgeExpiredMedia']) expect(j.jobs.map((x) => x.name), `jobs: ${n}`).toContain(n);
    // a member cannot read job status
    const m = await seed(request);
    expect([401, 403]).toContain((await request.get(`${API}/ops/jobs`, { headers: bearer(m.token) })).status());
  });
});
