import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { API, FAULT, bearer, findVillage, freshText, openCivicAs, report, seedPerson, uniq } from './civic-seed';
import { startOnCivicTab } from './civic-helpers';
test.beforeEach(async ({ page }) => { await startOnCivicTab(page, 'roles'); });

// Real server: moderators are real core roles created through the test-only seeding route; held reports come from the real moderation rules.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const serious = async (page: Page) => (await new AxeBuilder({ page }).include('[data-testid=civic-home]').withTags(TAGS).analyze()).violations
  .filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);

const held = (tag: string) => `Mr Ramesh Kumar took a bribe ${tag} ${uniq()} ${uniq()} ${uniq()}`; // unique words: similar visible reports would be merged
const item = (page: Page, tag: string) => page.getByTestId('mod-item').filter({ hasText: tag });

test.describe('moderation (S-142)', () => {
  test('@E2E-157 queue shows rule reasons and metrics; approve, reject, escalate and appeal uphold hit the real server', async ({ page, request }) => {
    const village = await findVillage(request, 'Kolluru');
    const mod = await seedPerson(request, [{ role: 'moderator' }]);
    const reporter = await seedPerson(request);
    const t = { a: `e2ea${uniq()}`, b: `e2eb${uniq()}`, c: `e2ec${uniq()}`, d: `e2ed${uniq()}` };
    const ids: Record<string, string> = {};
    for (const [k, tag] of Object.entries(t)) {
      const r = await report(request, reporter.token, { category: k === 'a' ? 'law_order' : 'water', village: village.lgd, text: held(tag) });
      expect(r.held, `${k} should be held by the real rules`).toBe(true);
      ids[k] = r.id;
    }
    const ap = await request.post(`${API}/issues/${ids.c}/appeal`, { headers: bearer(reporter.token), data: { reason: 'I did not name anyone' } });
    expect(ap.status()).toBe(201);

    await openCivicAs(page, mod.token);
    await page.getByTestId('console-tab-moderator').click();
    await expect(page.getByTestId('mod-hold-rate')).toHaveText(/%$/);
    await expect(page.getByTestId('mod-fp-rate')).toBeVisible();
    await expect(page.getByTestId('mod-lex-version')).toBeVisible();
    await expect(item(page, t.a).getByTestId('mod-reasons')).toContainText(/\w/);
    await expect(item(page, t.c).getByTestId('mod-appeal')).toContainText('I did not name anyone');
    expect(await serious(page)).toEqual([]);

    await item(page, t.a).getByTestId('mod-approve').click();
    await expect(item(page, t.a)).toHaveCount(0);
    expect((await (await request.get(`${API}/issues/${ids.a}`)).json()).id).toBe(ids.a); // released: now public
    await item(page, t.b).getByTestId('mod-reject').click();
    await expect(item(page, t.b)).toHaveCount(0);
    expect((await request.get(`${API}/issues/${ids.b}`)).status()).toBe(404); // taken down: not public
    await item(page, t.c).getByTestId('mod-uphold').click();
    await expect(item(page, t.c).getByTestId('mod-appeal')).toHaveCount(0); // appeal decided; the hold itself stays
    expect((await request.get(`${API}/issues/${ids.c}`)).status()).toBe(404);
    await item(page, t.d).getByTestId('mod-escalate').click();
    await expect(item(page, t.d)).toContainText(/Escalated to an admin/); // still held, now an admin decision
    await expect(item(page, t.d).getByTestId('mod-escalate')).toHaveCount(0);

    // escalated reports are an admin decision: the moderator sees them in the Escalated list and is told so
    await page.getByTestId('mq-status').selectOption('escalated');
    await expect(item(page, t.d)).toHaveCount(1);
    await item(page, t.d).getByTestId('mod-approve').click();
    await expect(page.getByTestId('civic-error')).toContainText(/Only an admin/);
    const admin = await seedPerson(request, [{ role: 'admin' }]);
    const done = await request.post(`${API}/issues/${ids.d}/moderate`, { headers: bearer(admin.token), data: { decision: 'approve' } });
    expect(done.ok(), await done.text()).toBe(true);
  });

  test('@E2E-157 lexicon: propose, own proposal cannot be reviewed, a second moderator approves and the version moves', async ({ page, browser, request }) => {
    const m1 = await seedPerson(request, [{ role: 'moderator' }]);
    const m2 = await seedPerson(request, [{ role: 'moderator' }]);
    const term = `zzterm${uniq()}`;
    const before = (await (await request.get(`${API}/issues/moderation/lexicon`, { headers: bearer(m1.token) })).json()).version as number;

    await openCivicAs(page, m1.token, 'te');
    await page.getByTestId('console-tab-moderator').click();
    await page.getByTestId('lx-term').fill(term);
    await page.getByTestId('lx-add').click();
    await expect(page.getByTestId('lx-msg')).toBeVisible();
    const mine = page.getByTestId('lx-item').filter({ hasText: term });
    await expect(mine.getByTestId('lx-meta')).toContainText('0/1');
    await mine.getByTestId('lx-accept').click();
    await expect(page.getByTestId('civic-error')).toContainText(/మీ స్వంత ప్రతిపాదన/); // independent review is enforced and explained
    await page.getByTestId('lx-term').fill(term);
    await page.getByTestId('lx-add').click();
    await expect(page.getByTestId('civic-error')).toContainText(/అదే ప్రతిపాదన/); // duplicate proposal
    expect(await serious(page)).toEqual([]);

    const ctx = await browser.newContext();
    try {
      const p2 = await ctx.newPage();
      await startOnCivicTab(p2, 'roles');
      await openCivicAs(p2, m2.token);
      await p2.getByTestId('console-tab-moderator').click();
      await p2.getByTestId('lx-item').filter({ hasText: term }).getByTestId('lx-accept').click();
      await expect(p2.getByTestId('lx-msg')).toContainText(/Applied/);
    } finally { await ctx.close(); }
    const after = (await (await request.get(`${API}/issues/moderation/lexicon`, { headers: bearer(m1.token) })).json()).version as number;
    expect(after).toBe(before + 1);
  });

  test('@E2E-157 a plain citizen gets the 403 state from the real queue and lexicon routes', async ({ page, request }) => {
    const citizen = await seedPerson(request);
    // the client is made to believe it is a moderator (fault injection on /admin/me only); the real server still refuses
    await page.route(`${FAULT}/admin/me`, (r) => r.fulfill({ json: { person_id: citizen.personId, roles: ['moderator'], mfa: { enrolled: false, confirmed: false } } }));
    await openCivicAs(page, citizen.token);
    await page.getByTestId('console-tab-moderator').click();
    await expect(page.getByTestId('mod-queue').getByTestId('gate-403')).toBeVisible();
    await expect(page.getByTestId('mod-lexicon').getByTestId('gate-403')).toBeVisible();
  });
});

// S-268 (E2E-513): a moderator takes a public report down; the public list stops showing it at once, and opening the list again when nothing changed is
// answered 304 from the browser's cache (the list is asked with cache: no-cache, so each opening revalidates with If-None-Match).
test.describe('takedown and the public list cache (S-268)', () => {
  test('@E2E-513 after a takedown the public list no longer shows the report, and reopening the unchanged list is answered 304', async ({ page, request }) => {
    const village = await findVillage(request, 'Kolluru');
    const mod = await seedPerson(request, [{ role: 'moderator' }]);
    const reporter = await seedPerson(request);
    const tag = `takedown${uniq()}`;
    const r = await report(request, reporter.token, { category: 'water', village: village.lgd, text: freshText(tag) });
    expect(r.held).toBeFalsy(); // public from the start

    const lists: { status: number; url: string }[] = [];
    page.on('response', (res) => { if (res.request().method() === 'GET' && /\/civic\/issues\?/.test(res.url()) && res.url().includes(`q=${tag}`)) lists.push({ status: res.status(), url: res.url() }); });
    // Chromium's cache merges a revalidation answered 304 into a 200 for Playwright's response event, so the wire status is read from the protocol:
    // the status the server really sent for each list request (Network.responseReceivedExtraInfo carries the raw status line).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const urlOf = new Map<string, string>();
    const wire: number[] = [];
    cdp.on('Network.requestWillBeSent', (e) => { urlOf.set(e.requestId, e.request.url); });
    cdp.on('Network.responseReceivedExtraInfo', (e) => { const u = urlOf.get(e.requestId) ?? ''; if (/\/civic\/issues\?/.test(u) && u.includes(`q=${tag}`)) wire.push(e.statusCode); });
    await startOnCivicTab(page, 'mine');
    const open = async () => {
      await page.goto('/');
      await openCivicAs(page, reporter.token);
      const answered = page.waitForResponse((x) => /\/civic\/issues\?/.test(x.url()) && x.url().includes(`q=${tag}`));
      await page.getByTestId('if-q').fill(tag);
      await answered;
    };
    await open();
    await expect(page.getByTestId('issue-feed')).toContainText(tag, { timeout: 15_000 });

    const down = await request.post(`${API}/issues/${r.id}/moderate`, { headers: bearer(mod.token), data: { decision: 'reject' } });
    expect(down.ok(), await down.text()).toBe(true);
    await open();
    await expect(page.getByTestId('issue-feed').getByTestId('issue-item').filter({ hasText: tag })).toHaveCount(0); // gone at once: the answer changed, so it is a full 200
    expect(lists[lists.length - 1].status).toBe(200);

    const before = lists.length;
    await open(); // nothing changed since the last opening
    await expect(page.getByTestId('issue-feed').getByTestId('issue-item').filter({ hasText: tag })).toHaveCount(0);
    expect(wire.slice(-1), 'the unchanged list is revalidated with If-None-Match and the server answers 304 on the wire').toEqual([304]);
    // shown in the test output so the video and the log carry it
    console.log(`public list answers after the takedown, as the server sent them: ${wire.slice(-2).join(', ')} (the browser reports them as ${lists.slice(-2).map((l) => l.status).join(', ')})`);
  });
});
