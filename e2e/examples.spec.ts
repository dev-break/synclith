import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { inStorage } from './helpers.js';

/*
 * The examples in a real browser, every frontend with every server. The names of the projects say
 * which combination a run is about, see playwright.config.ts.
 */

/** The third one is confidential and never stored. */
const STORED = 2;
const signIn = async (page: Page, name: string) => {
  await page.goto('/');
  await page.getByRole('button', { name: `Sign in as ${name}` }).click();
  await expect(page.getByRole('status')).toHaveText('Up to date');
};
const rate = (page: Page) => page.getByRole('row', { name: 'Standard' }).getByRole('cell').first();
const setRate = async (page: Page, percent: number) => {
  const field = page.getByLabel('Percent for Standard');
  await field.fill(String(percent));
  await field.blur();
  await expect(rate(page)).toHaveText(`${percent}%`);
};
const contexts: BrowserContext[] = [];
const user = async (browser: Browser, baseURL: string | undefined, name: string) => {
  const context = await browser.newContext({ baseURL: baseURL! });
  contexts.push(context);
  const page = await context.newPage();
  await signIn(page, name);
  return page;
};
/** Requests to `/sync` from now on. */
const countRequests = (target: Page | BrowserContext) => {
  const requests: string[] = [];
  target.on('request', (request) => {
    if (request.url().endsWith('/api/synclith/sync')) requests.push(request.postData() ?? '');
  });
  return requests;
};

// All tests of a project share one database, and all of them change the same rate.
test.describe.configure({ mode: 'serial' });

// Left open, they are recorded for the traces of all later tests, which makes WebKit very slow.
test.afterEach(() => Promise.all(contexts.splice(0).map((context) => context.close())));

test('a change reaches somebody else with one request', async ({ browser, baseURL }) => {
  const alice = await user(browser, baseURL, 'alice');
  const bob = await user(browser, baseURL, 'bob');
  await setRate(alice, 12);
  await expect(rate(bob)).toHaveText('12%');
  const requests = countRequests(bob);
  await setRate(alice, 13);
  await expect(rate(bob)).toHaveText('13%');
  await expect(bob.getByRole('option', { name: 'Standard, 13%' })).toBeAttached();
  expect(requests).toHaveLength(1);
  expect(Object.keys(JSON.parse(requests[0]!).known)).toEqual(['tax-rates']);
});

test('an empty field is not a rate of 0%, and an order needs an amount', async ({
  browser,
  baseURL,
}) => {
  const alice = await user(browser, baseURL, 'alice');
  await setRate(alice, 14);
  const requests: string[] = [];
  alice.on('request', (request) => requests.push(`${request.method()} ${request.url()}`));
  const field = alice.getByLabel('Percent for Standard');
  await field.fill('');
  await field.blur();
  await alice.getByLabel('Net amount').fill('');
  await alice.getByRole('button', { name: 'Place order' }).click();
  await alice.waitForTimeout(200);
  expect(requests.filter((request) => !request.includes('/synclith/'))).toEqual([]);
  await expect(rate(alice)).toHaveText('14%');
  for (const [path, method, data] of [
    ['/api/tax-rates/standard', 'PUT', { percent: null }],
    ['/api/tax-rates/standard', 'PUT', { percent: '' }],
    ['/api/orders', 'POST', { country: 'KZ', net: -100, taxCode: 'standard', versions: {} }],
  ] as const) {
    const response = await alice.request.fetch(path, { method, data });
    expect([400, 422], `${method} ${path}`).toContain(response.status());
  }
});

test('whoever cannot sign out is told so', async ({ page }) => {
  await signIn(page, 'alice');
  await page.route('**/api/session', (route) => route.abort());
  await page.getByRole('button', { name: 'Sign out alice' }).click();
  await expect(page.getByRole('alert')).toContainText('still signed in');
  await expect(page.getByText('Wholesale')).toHaveCount(0);
});

test('after a reload, data is there before the server has answered', async ({ page }) => {
  await signIn(page, 'bob');
  await inStorage(page, STORED);
  const before = await rate(page).textContent();
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/synclith/sync', async (route) => {
    await released;
    await route.continue();
  });
  await page.reload();
  await expect(rate(page)).toHaveText(before!);
  await expect(page.getByRole('button', { name: 'Place order' })).toBeEnabled();
  release();
  await expect(page.getByRole('status')).toHaveText('Up to date');
});

test('an order with an outdated rate is refused, and accepted once it is right', async ({
  browser,
  baseURL,
}) => {
  const alice = await user(browser, baseURL, 'alice');
  const bob = await user(browser, baseURL, 'bob');
  await setRate(alice, 20);
  await expect(rate(bob)).toHaveText('20%');
  // From here on, Bob hears about nothing, as behind a proxy that swallows WebSockets.
  await bob.routeWebSocket('**/api/synclith/events', () => undefined);
  await bob.reload();
  await expect(rate(bob)).toHaveText('20%');
  await expect.poll(() => bob.getByRole('status').textContent()).toBe('No live updates');
  await setRate(alice, 22);
  await expect(rate(bob)).toHaveText('20%');
  const order = bob.getByRole('button', { name: 'Place order' });
  await order.click();
  await expect(bob.getByRole('alert')).toContainText('has changed in the meantime');
  await expect(rate(bob)).toHaveText('22%');
  await order.click();
  await expect(bob.getByRole('alert')).toHaveText('Accepted. Total: 122.00');
});

test('changes made while offline appear when the connection is back', async ({
  browser,
  baseURL,
}) => {
  const alice = await user(browser, baseURL, 'alice');
  const bob = await user(browser, baseURL, 'bob');
  await setRate(alice, 30);
  await expect(rate(bob)).toHaveText('30%');
  await bob.context().setOffline(true);
  await setRate(alice, 31);
  await expect(rate(bob)).toHaveText('30%');
  await bob.context().setOffline(false);
  await expect(rate(bob)).toHaveText('31%');
  await expect(bob.getByRole('status')).toHaveText('Up to date');
});

test('users see what they may see, also one after the other', async ({ page }) => {
  await signIn(page, 'alice');
  await expect(page.getByText('Wholesale: 15%')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out alice' }).click();
  await expect(page.getByText('Wholesale')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in as bob' }).click();
  await expect(page.getByRole('status')).toHaveText('Up to date');
  await expect(rate(page)).toBeVisible();
  await expect(page.getByText('Wholesale')).toHaveCount(0);
  await expect(page.getByLabel('Percent for Standard')).toHaveCount(0);
  // Both users have a cache of their own.
  await inStorage(page, 2 * STORED);
  const stored = await page.evaluate(async () => {
    const [database] = await indexedDB.databases();
    const request = indexedDB.open(database!.name!);
    const db = await new Promise<IDBDatabase>((resolve) => {
      request.onsuccess = () => resolve(request.result);
    });
    const contents = await Promise.all(
      [...db.objectStoreNames].map(
        (name) =>
          new Promise((resolve) => {
            const all = db.transaction(name).objectStore(name).getAll();
            all.onsuccess = () => resolve(all.result);
          }),
      ),
    );
    return JSON.stringify(contents);
  });
  expect(stored).toContain('Kazakhstan');
  // Alice has seen it, but it was declared as confidential.
  expect(stored).not.toContain('Wholesale');
});

test('tabs share downloads, and signing out', async ({ browser, baseURL }) => {
  const first = await user(browser, baseURL, 'alice');
  const second = await first.context().newPage();
  await second.goto('/');
  await expect(second.getByRole('status')).toHaveText('Up to date');
  const requests = countRequests(first.context());
  await setRate(first, 41);
  await expect(rate(second)).toHaveText('41%');
  expect(requests).toHaveLength(1);
  await second.getByRole('button', { name: 'Sign out alice' }).click();
  await expect(first.getByRole('heading', { name: 'Who are you?' })).toBeVisible();
});
