import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import {
  changeOnServer,
  fillInvoice,
  inStorage,
  inSync,
  knownVersions,
  originOf,
  signIn,
  storedData,
  watchReference,
} from './helpers.js';

const SYNC = '**/api/synclith/sync';
const DATASETS = 15;

/**
 * From now on, connections never say anything. Otherwise the versions they announce may
 * confirm the cache before the request is sent, and then there is no request.
 */
const silenceEvents = (page: Page) =>
  page.routeWebSocket('**/api/synclith/events', () => undefined);

test.describe('cache', () => {
  test('a reload confirms versions with one request and downloads nothing', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await inStorage(page, DATASETS);
    await silenceEvents(page);
    const requests = watchReference(page);
    const [response] = await Promise.all([page.waitForResponse(SYNC), page.reload()]);
    await inSync(page);
    expect(requests).toHaveLength(1);
    const body = (await response.json()) as { current: string[]; changed: object };
    expect(body.current).toHaveLength(DATASETS);
    expect(body.changed).toEqual({});
  });

  test('the interface is usable before the server has answered', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await inStorage(page, DATASETS);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(SYNC, async (route) => {
      await gate;
      await route.continue();
    });
    await silenceEvents(page);
    await page.reload();
    await expect(page.getByRole('cell', { name: 'Granite & Pine' }).first()).toBeVisible();
    await expect(page.getByText('Verifying reference data')).toBeVisible();
    release();
    await expect(page.getByText('Verifying reference data')).toHaveCount(0);
  });

  test('is reused when the same user signs in again', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await silenceEvents(page);
    const requests = watchReference(page);
    await page.getByRole('button', { name: /Ines Duarte/ }).click();
    await expect(page.getByText('HN-2026-0046')).toBeVisible();
    await inSync(page);
    expect(requests).toHaveLength(1);
    expect(Object.values(knownVersions(requests[0]!)).every((version) => version !== null)).toBe(
      true,
    );
  });

  test('contains no credentials', async ({ page, context }) => {
    await signIn(page);
    await inSync(page);
    await inStorage(page, DATASETS);
    const stored = await storedData(page);
    expect(stored).toContain('Aldermoor Shipping');
    for (const { value } of await context.cookies()) expect(stored).not.toContain(value);
    expect(stored).not.toMatch(/token|cookie|authorization|Ines Duarte/i);
  });

  test('is optional: everything works without IndexedDB', async ({ page }) => {
    await page.addInitScript(() => {
      IDBFactory.prototype.open = () => {
        throw new DOMException('Blocked by policy', 'SecurityError');
      };
    });
    await signIn(page);
    await inSync(page);
    await changeOnServer(page, 'transaction-statuses');
    await expect(page.getByRole('cell', { name: 'Sent to customer' }).first()).toBeVisible();
  });

  test('survives a full disk', async ({ page }) => {
    await page.addInitScript(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException('Disk full', 'QuotaExceededError');
      };
    });
    await signIn(page);
    await inSync(page);
  });
});

test.describe('live updates', () => {
  test('a change appears without any action, with one small request', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    const requests = watchReference(page);
    await changeOnServer(page, 'transaction-statuses');
    await expect(page.getByRole('cell', { name: 'Sent to customer' }).first()).toBeVisible();
    await inSync(page);
    expect(requests).toHaveLength(1);
    expect(Object.keys(knownVersions(requests[0]!))).toEqual(['transaction-statuses']);
  });

  test('several changes in one transaction share one request', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    const requests = watchReference(page);
    await changeOnServer(page, 'transaction-statuses', 'customers', 'document-types');
    await expect(page.getByRole('cell', { name: 'Tax invoice' }).first()).toBeVisible();
    await inSync(page);
    expect(requests).toHaveLength(1);
  });

  test('changes made offline are found after reconnecting', async ({ page, context }) => {
    await signIn(page);
    await inSync(page);
    await page.goto('/lab');
    await inSync(page);
    const requests = watchReference(page);
    await page.locator('[data-scenario="missed-change"] button').click();
    const outcome = page.locator('[data-scenario="missed-change"]').getByRole('status');
    await expect(outcome).toContainText('kept the old rate');
    await expect(outcome).toContainText('Detected by comparing versions');
    await inSync(page);
    const downloads = requests.filter((request) => request.method() === 'POST');
    expect(downloads.length).toBeLessThanOrEqual(2);
    expect(context.pages()).toHaveLength(1);
  });

  test('losing the network keeps the interface usable and recovers', async ({ page, context }) => {
    await signIn(page);
    await inSync(page);
    await context.setOffline(true);
    await page.getByRole('link', { name: 'New invoice' }).click();
    await expect(page.getByLabel('Tax rate')).toContainText('Standard rate, 20%');
    await context.setOffline(false);
    await changeOnServer(page, 'tax-rates');
    await expect(page.getByLabel('Tax rate')).toContainText('Standard rate, 22%', {
      timeout: 15_000,
    });
  });
});

test('new data does not undo what the user has chosen in a form', async ({ page }) => {
  await signIn(page);
  await fillInvoice(page);
  await page.getByLabel('Currency').selectOption('EUR');
  await changeOnServer(page, 'customers');
  await expect(page.getByLabel('Customer')).toContainText('Aldermoor Maritime');
  await expect(page.getByLabel('Currency')).toHaveValue('EUR');
});

test.describe('tabs', () => {
  const openTabs = async (page: Page, count: number) => {
    const pages = await Promise.all(Array.from({ length: count }, () => page.context().newPage()));
    const requests = watchReference(...pages);
    await Promise.all(pages.map((tab) => tab.goto('/invoices')));
    await Promise.all(pages.map((tab) => inSync(tab)));
    return { pages, requests };
  };

  test('opened together with an empty cache download the data once', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await page.goto('about:blank');
    const cleaner = await page.context().newPage();
    await cleaner.route('**/empty', (route) => route.fulfill({ body: 'empty' }));
    await cleaner.goto('/empty');
    await cleaner.evaluate(
      () =>
        new Promise((resolve) => {
          const request = indexedDB.deleteDatabase('synclith:halden');
          request.onsuccess = resolve;
        }),
    );
    const { requests } = await openTabs(page, 4);
    const downloads = requests.filter((r) => Object.values(knownVersions(r)).includes(null));
    expect(downloads).toHaveLength(1);
  });

  test('share the download of a change', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    const { pages, requests } = await openTabs(page, 3);
    const before = requests.length;
    const own = watchReference(page);
    await changeOnServer(page, 'transaction-statuses');
    for (const tab of [page, ...pages]) {
      await expect(tab.getByRole('cell', { name: 'Sent to customer' }).first()).toBeVisible();
    }
    await Promise.all([page, ...pages].map((tab) => inSync(tab)));
    const answered = [...requests.slice(before), ...own].map(knownVersions);
    expect(answered).toHaveLength(1);
  });

  test('sign out together', async ({ page }) => {
    await signIn(page);
    const { pages } = await openTabs(page, 2);
    await page.getByRole('button', { name: 'Sign out' }).click();
    for (const tab of pages) {
      await expect(tab.getByRole('button', { name: /Mira Osei/ })).toBeVisible();
      await expect(tab.getByText('HN-2026')).toHaveCount(0);
    }
  });
});

test.describe('users and permissions', () => {
  test('signing out while the data is loading shows no error', async ({ page }) => {
    // Slow enough to press the button before the data has arrived.
    await page.context().request.put('/api/lab/latency', { data: { milliseconds: 800 } });
    await page.goto('/');
    await page.getByRole('button', { name: /Ines Duarte/ }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: /Mira Osei/ })).toBeVisible();
    // The attempt that was waiting for the data fails now. It must not take the screen back.
    await page.waitForTimeout(1500);
    await expect(page.getByRole('button', { name: /Mira Osei/ })).toBeVisible();
    await expect(page.getByText('could not load')).toHaveCount(0);
  });

  test('another user gets nothing from the previous user', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    const requests = watchReference(page);
    await page.getByRole('button', { name: /Mira Osei/ }).click();
    await expect(page.getByText('HN-2026-0046')).toBeVisible();
    await inSync(page);
    expect(Object.values(knownVersions(requests[0]!)).every((version) => version === null)).toBe(
      true,
    );
    await page.getByRole('link', { name: 'Reference data' }).click();
    await page.getByRole('button', { name: /Departments/ }).click();
    await expect(page.getByRole('cell', { name: 'Finanzas' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Logistics', exact: true })).toHaveCount(0);
  });

  test('a tab of the previous user is cleared even if it missed the switch', async ({ page }) => {
    // Without BroadcastChannel only the server can tell the tab that the user has changed.
    const stale = await page.context().newPage();
    await stale.addInitScript(() => Reflect.deleteProperty(window, 'BroadcastChannel'));
    await signIn(page);
    await page.route('**/api/session', (route) => route.continue());
    await stale.addInitScript(() => {
      window.BroadcastChannel = class extends EventTarget {
        postMessage() {}
        close() {}
      } as unknown as typeof BroadcastChannel;
    });
    await stale.goto('/reference');
    await inSync(stale);
    await stale.getByRole('button', { name: /Departments/ }).click();
    await expect(stale.getByRole('cell', { name: 'Logistics', exact: true })).toBeVisible();
    await page.context().request.post(`${new URL(page.url()).origin}/api/session`, {
      data: { userId: 'mira' },
    });
    await stale.evaluate(() => window.dispatchEvent(new Event('online')));
    await changeOnServer(page, 'departments');
    await expect(stale.getByText('Mira Osei')).toBeVisible({ timeout: 20_000 });
    await expect(stale.getByRole('cell', { name: 'Logistics', exact: true })).toHaveCount(0);
  });

  test('repeated notifications tell every user their own versions only', async ({
    page,
    browser,
    baseURL,
  }) => {
    await signIn(page, 'Tomas Berg');
    // An auditor of the other organization, in the same workspace.
    const context = await browser.newContext({ baseURL: baseURL! });
    const cookies = await page.context().cookies();
    await context.addCookies(cookies.filter(({ name }) => name === 'halden_workspace'));
    const other = await context.newPage();
    const messages: { type: string; versions: Record<string, string> }[] = [];
    other.on('websocket', (socket) =>
      socket.on('framereceived', ({ payload }) => {
        messages.push(JSON.parse(String(payload)) as (typeof messages)[number]);
      }),
    );
    await signIn(other, 'Mira Osei');
    await inSync(other);
    const ready = messages.find(({ type }) => type === 'ready')!;
    expect(Object.keys(ready.versions)).not.toContain('cost-centers');

    const url = `${originOf(page)}/api/lab/repeat-notifications`;
    expect((await page.context().request.post(url)).status()).toBe(204);
    const repeated = () => messages.filter(({ type }) => type === 'changed');
    await expect.poll(() => repeated().length).toBe(5);
    for (const { versions } of repeated()) expect(versions).toEqual(ready.versions);
    await context.close();
  });

  test('losing a permission removes the data from screen and storage', async ({ page }) => {
    await signIn(page);
    await inSync(page);
    await inStorage(page, DATASETS);
    expect(await storedData(page)).toContain('Plant Halden');
    await page.context().request.put(`${new URL(page.url()).origin}/api/lab/role`, {
      data: { role: 'auditor' },
    });
    await expect.poll(() => storedData(page)).not.toContain('Plant Halden');
    await page.goto('/reference');
    await expect(page.getByRole('button', { name: /Cost centers/ })).toBeDisabled();
  });
});

test('an operation based on outdated data is refused, explained and repeatable', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/lab');
  await page.locator('[data-scenario="stale-operation"] button').click();
  await expect(page.getByRole('heading', { name: 'New invoice' })).toBeVisible();
  await expect(page.getByText('5,760.00 NOK')).toBeVisible();
  await expect(page.getByText('Live updates interrupted')).toBeVisible();
  await page.waitForTimeout(500);
  const requests = watchReference(page);
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('Standard rate: 20% is now 22%.')).toBeVisible();
  await expect(page.getByText('5,856.00 NOK')).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(Object.keys(knownVersions(requests[0]!))).toEqual(['tax-rates']);
  await page.getByRole('button', { name: 'Create with current data' }).click();
  await expect(page.getByText('Total 5,856.00 NOK at 22% tax')).toBeVisible();
  // The channel was cut to keep the form outdated. It does not stay cut afterwards.
  await inSync(page);
});

for (const scenarios of [
  [
    'navigation',
    'clear-cache',
    'force-refresh',
    'change-one',
    'change-several',
    'repeat-notifications',
    'missed-change',
  ],
  ['change-role', 'switch-user', 'sign-in-again', 'reload', 'first-visit'],
  ['tabs'],
]) {
  test(`lab scenarios run: ${scenarios.join(', ')}`, async ({ page }) => {
    await signIn(page);
    await page.goto('/lab');
    for (const id of scenarios) {
      const scenario = page.locator(`[data-scenario="${id}"]`);
      await scenario.getByRole('button').click();
      const outcome = scenario.getByRole('status');
      await expect(outcome).toBeVisible({ timeout: 15_000 });
      if (id === 'tabs') await expect(outcome).toContainText('2 of 2 other tabs updated');
      if (id === 'repeat-notifications')
        await expect(outcome).toContainText('0 reference requests');
    }
  });
}
