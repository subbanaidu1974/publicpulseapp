import { test, expect, type Page } from '@playwright/test';
import { openCivicAs, seedPerson } from './civic-identity-helpers';
import { revealNav } from './helpers';

/** The Personal documents vault. The "documents" here are made-up blank pictures; no real ID is ever used. */
const PIN = '483920';

async function openPersonal(page: Page) {
  const nav = page.getByTestId('nav-personal');
  if (!(await nav.isVisible())) await revealNav(page);
  await nav.click();
  await expect(page.getByTestId('personal-page')).toBeVisible();
}
/** Everything the vault wrote, as text, to show nothing is stored in the clear. */
const dump = (page: Page) => page.evaluate(() => new Promise<string>((resolve) => {
  const open = indexedDB.open('pp-vault');
  open.onsuccess = () => {
    const all = open.result.transaction('kv').objectStore('kv').getAll();
    all.onsuccess = () => resolve(all.result.map((v: { data?: ArrayBuffer }) => (v.data ? new TextDecoder().decode(v.data) : JSON.stringify(v))).join('\n'));
  };
}));

test.describe('personal documents vault', () => {
  test('a document is saved encrypted, needs the PIN to see, and can be deleted', async ({ page, request }) => {
    const me = await seedPerson(request);
    await openCivicAs(page, me.token, 'en');
    await openPersonal(page);
    await page.getByTestId('personal-pin').fill('111111');
    await page.getByTestId('personal-pin-again').fill('111111');
    await page.getByTestId('personal-create').click();
    await expect(page.getByTestId('personal-message')).toContainText('not all the same');
    await page.getByTestId('personal-pin').fill(PIN);
    await page.getByTestId('personal-pin-again').fill(PIN);
    await page.getByTestId('personal-create').click();

    await expect(page.getByTestId('personal-status-pan')).toHaveText('Not added');
    const picture = await page.screenshot({ clip: { x: 0, y: 0, width: 60, height: 40 } }); // a made-up picture, not a document
    await page.getByTestId('personal-add-pan').click();
    await page.getByTestId('personal-file-pan').setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: picture });
    await page.getByTestId('personal-save-pan').click();
    await expect(page.getByTestId('personal-status-pan')).toHaveText('Saved');
    const raw = await dump(page);
    expect(raw).not.toContain('data:image');
    expect(raw).not.toContain(PIN);

    await page.getByTestId('personal-lock').click();
    await expect(page.getByTestId('personal-page-pan')).toHaveCount(0);
    await page.getByTestId('personal-pin').fill('902817');
    await page.getByTestId('personal-unlock').click();
    await expect(page.getByTestId('personal-message')).toContainText('Wrong PIN');
    await page.getByTestId('personal-pin').fill(PIN);
    await page.getByTestId('personal-unlock').click();
    await page.getByTestId('personal-view-pan').click();
    await expect(page.getByTestId('personal-page-pan')).toBeVisible();

    await page.getByTestId('personal-remove-pan').click();
    await page.getByTestId('personal-confirm-remove-pan').click();
    await expect(page.getByTestId('personal-status-pan')).toHaveText('Not added');
  });

  test('temporary Skip PIN: offered only where nobody chose a PIN', async ({ page, request }) => {
    const me = await seedPerson(request);
    await openCivicAs(page, me.token, 'en');
    await openPersonal(page);
    await page.getByTestId('personal-skip-pin').click();
    await page.getByTestId('personal-lock').click();
    await page.getByTestId('personal-skip-pin').click();
    await expect(page.getByTestId('personal-lock')).toBeVisible();
    await page.getByTestId('personal-lock').click();

    // After choosing a real PIN the shortcut is gone, so it can never use up that vault's tries.
    await page.getByTestId('personal-forgot').click();
    await page.getByTestId('personal-erase').click();
    await expect(page.getByTestId('personal-create')).toBeVisible();
    await page.getByTestId('personal-pin').fill('902817');
    await page.getByTestId('personal-pin-again').fill('902817');
    await page.getByTestId('personal-create').click();
    await page.getByTestId('personal-lock').click();
    await expect(page.getByTestId('personal-unlock')).toBeVisible();
    await expect(page.getByTestId('personal-skip-pin')).toHaveCount(0);
  });

  test('another account on the same browser does not see the first vault', async ({ page, request }) => {
    const first = await seedPerson(request);
    const second = await seedPerson(request);
    await openCivicAs(page, first.token, 'en');
    await openPersonal(page);
    await page.getByTestId('personal-pin').fill(PIN);
    await page.getByTestId('personal-pin-again').fill(PIN);
    await page.getByTestId('personal-create').click();
    await expect(page.getByTestId('personal-lock')).toBeVisible();
    await page.evaluate((t) => { sessionStorage.setItem('civic-token', t); window.dispatchEvent(new Event('pp-session')); }, second.token);
    await expect(page.getByTestId('personal-create')).toBeVisible();
  });
});
