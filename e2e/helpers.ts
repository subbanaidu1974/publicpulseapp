import { expect, type APIRequestContext, type Page } from '@playwright/test';

/** Open the app home page for a state. */
export async function openHome(page: Page, state: 'AP' | 'TG' = 'AP') {
  await page.goto(`/?state=${state}&home=1`); // home=1: a phone-sized screen otherwise opens on sign-in
  await expect(page.getByTestId('state-switcher')).toBeVisible();
}

/** On narrow viewports the nav may be behind a menu button. */
export async function revealNav(page: Page) {
  const nav = page.getByTestId('nav-elections');
  if (await nav.isVisible()) return nav;
  const toggle = page.locator('#mobile-menu-toggle');
  if (await toggle.count()) await toggle.click();
  await expect(nav).toBeVisible();
  return nav;
}

export async function openElections(page: Page, state: 'AP' | 'TG' = 'AP') {
  await openHome(page, state);
  const nav = await revealNav(page);
  await nav.click();
  await expect(page.getByTestId('elections-year-select')).toBeVisible();
}

export async function selectElection(page: Page, year: string, type: string) {
  await page.getByTestId('elections-year-select').selectOption(year);
  await page.getByTestId('elections-type-select').selectOption(type);
}

/** Go to a top-level tab by its nav label (Analytics, Constituencies, Methodology ...). */
export async function gotoTab(page: Page, label: RegExp) {
  const nav = page.getByTestId('nav-elections');
  if (!(await nav.isVisible())) await revealNav(page);
  const scope = page.locator('#mobile-navigation, nav, header').filter({ has: nav }).first();
  await scope.getByRole('button', { name: label }).first().click();
}

/** Search a constituency and open its profile. */
export async function openConstituency(page: Page, query: string) {
  await page.getByTestId('constituency-search').fill(query);
  const result = page.getByTestId('constituency-result').first();
  await expect(result).toBeVisible();
  await result.click();
  await expect(page.getByTestId('constituency-profile')).toBeVisible();
}

export interface SeatInfo { acNo: number; acName: string; acNameTe?: string }

/** Fetch seats for a state's latest assembly election straight from the API, so tests do not hard-code seat names. */
export async function apiSeats(request: APIRequestContext, state: 'AP' | 'TG'): Promise<SeatInfo[]> {
  const states = await (await request.get('/api/v1/states')).json();
  const cfg = (states.states as { code: string; elections: { year: number; type: string }[] }[]).find((s) => s.code === state)!;
  const latest = cfg.elections.filter((e) => e.type === 'assembly').sort((a, b) => b.year - a.year)[0];
  const res = await request.get(`/api/v1/elections?state=${state}&year=${latest.year}&type=assembly`);
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  const seats = (body.seats ?? body.results) as SeatInfo[];
  expect(seats.length).toBeGreaterThan(0);
  return seats;
}

/** A random valid Indian mobile number. */
export const randomPhone = () => '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
