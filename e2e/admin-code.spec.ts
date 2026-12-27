import { expect, test } from '@playwright/test';
import { enrolAdmin, openCivicAs, seedPerson } from './civic-seed';

/** S-277: the console asks for an authenticator code before an admin change, and one code then covers the changes that follow. */
test('@E2E-720 the polls console refuses without a code, accepts one, and does not ask again for the next change', async ({ page, request }) => {
  const a = await seedPerson(request, [{ role: 'admin' }]);
  const totp = await enrolAdmin(request, a.token);
  await openCivicAs(page, a.token);
  await page.getByTestId('admin-more').click({ timeout: 2500 }).catch(() => undefined);
  await page.getByTestId('civic-tab-roles').click();
  await page.getByTestId('console-tab-admin').click();
  await page.getByTestId('polls-admin-link').click();
  const title = `Code check ${Date.now() % 100000}`;
  await page.getByTestId('pa-title').fill(title);
  await page.getByTestId('pa-text-0').fill('Is the main road safe to walk at night?');
  await page.getByTestId('pa-options-0').fill('Yes | అవును\nNo | కాదు');
  await page.getByTestId('pa-confirm').check();
  await page.getByTestId('pa-publish').click();
  await expect(page.getByTestId('polls-admin')).toContainText('Enter your 6-digit authenticator code first.');
  await page.getByTestId('pa-totp').fill(await totp.next());
  await page.getByTestId('pa-publish').click();
  await expect(page.getByTestId('pa-msg')).toContainText('Poll opened');
  await expect(page.getByTestId('pa-totp')).toHaveValue('');
  const item = page.getByTestId('pa-item').filter({ hasText: title });
  await item.getByTestId('pa-close').click(); // no code typed
  await expect(item).toHaveAttribute('data-status', 'closed');
});
