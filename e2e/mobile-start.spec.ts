import { expect, test } from '@playwright/test';

/** A phone-sized screen with nobody signed in opens on the sign-in screen (the civic tab); a wide screen, or ?home=1, opens the home page. */
test.describe('start screen by screen size', () => {
  test.describe('phone width', () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test('@E2E-500 a signed-out phone opens on the sign-in screen, with the home page one tap away', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /civic/i }).first()).toBeVisible();
      await expect(page.getByRole('button', { name: /log in/i })).toBeVisible();
      await expect(page.getByTestId('home-stat-seats')).toHaveCount(0);
    });

    test('@E2E-500 ?home=1 opens the home page on a phone', async ({ page }) => {
      await page.goto('/?home=1');
      await expect(page.getByTestId('state-switcher')).toBeVisible();
      await expect(page.getByTestId('home-stat-seats')).toBeVisible();
    });

    test('@E2E-500 a deep link on a phone is not replaced by sign-in', async ({ page }) => {
      await page.goto('/#/map/AP');
      await expect(page.getByTestId('map-page')).toBeVisible();
    });
  });

  test.describe('desktop width', () => {
    test.use({ viewport: { width: 1280, height: 800 } });

    test('@E2E-500 a desktop screen opens on the home page', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByTestId('home-stat-seats')).toBeVisible();
    });
  });
});
