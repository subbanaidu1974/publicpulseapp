import { test, expect } from '@playwright/test';

// The top bar on narrow phones: the chosen state's whole name is readable and nothing sits on top of the logo.
for (const width of [320, 360, 375]) {
  for (const lang of ['en', 'te']) {
    test(`@E2E-285 ${width}px ${lang}: the state picker shows the whole name and does not cover the logo`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      await page.addInitScript((l) => { try { localStorage.setItem('pp-lang', l); } catch { /* ignore */ } }, lang);
      await page.goto('/?state=AP');
      // the widest common sans fonts (DejaVu Sans on Linux, Verdana on Windows): only the picker gets it: a phone's own font is narrower, so this is the worst case for its width
      await page.addStyleTag({ content: '#app-navbar select { font-family: "DejaVu Sans", Verdana, sans-serif !important; }' });
      const select = page.getByTestId('state-switcher');
      await expect(select).toBeVisible();
      const m = await select.evaluate((s: HTMLSelectElement) => {
        // what the picker would need with only the chosen name in it and no width limit
        const c = s.cloneNode(false) as HTMLSelectElement;
        c.appendChild(s.options[s.selectedIndex].cloneNode(true));
        c.style.cssText = 'position:absolute;max-width:none;width:auto';
        s.parentElement!.appendChild(c);
        const need = c.getBoundingClientRect().width;
        c.remove();
        const logo = document.querySelector('#app-navbar svg')!.parentElement!.getBoundingClientRect();
        const box = s.getBoundingClientRect();
        return { need, has: box.width, left: box.left, logoRight: logo.right, scroll: document.documentElement.scrollWidth };
      });
      expect(m.has).toBeGreaterThanOrEqual(m.need - 0.5);
      expect(m.left).toBeGreaterThanOrEqual(m.logoRight);
      expect(m.scroll).toBeLessThanOrEqual(width);
      // signing in stays reachable at every width: in the bar, or in the menu on the narrowest phones
      if (width >= 360) await expect(page.getByTestId('sign-in-mobile')).toBeVisible();
      else {
        await expect(page.getByTestId('sign-in-mobile')).toBeHidden();
        await page.locator('#mobile-menu-toggle').click();
        await expect(page.locator('#mobile-navigation button').last()).toBeVisible(); // the sign-in button closes the menu list
      }
    });
  }
}
