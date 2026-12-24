import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { changeOnServer, fillInvoice, invoiceRequest, originOf, signIn } from './helpers.js';

/** Behavior both applications have in common. Runs against each of them. */

test('creates an invoice with values calculated by the server', async ({ page }) => {
  await signIn(page);
  await fillInvoice(page);
  await expect(page.getByText('1,200.00 NOK')).toBeVisible();
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('HN-2026-0047 was created')).toBeVisible();
  await page.getByRole('link', { name: 'Show invoices' }).click();
  const row = page.getByRole('row', { name: /HN-2026-0047/ });
  await expect(row).toContainText('Aldermoor Shipping');
  await expect(row).toContainText('1,200.00');
});

test('the form shows the amounts the server is going to store', async ({ page }) => {
  await signIn(page);
  await fillInvoice(page);
  // In binary floating point this total is 2.36499..., which would be shown as 2.36.
  await page.getByLabel('Tax rate').selectOption({ label: 'Reduced rate, 10%' });
  await page.getByLabel('Net amount').fill('2.15');
  await expect(page.getByText('2.37 NOK')).toBeVisible();
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('Total 2.37 NOK at 10% tax')).toBeVisible();
});

test('shows what is wrong with a form', async ({ page }) => {
  await signIn(page, 'Tomas Berg');
  await fillInvoice(page);
  await page.getByLabel('Net amount').fill('30000');
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('Your approval limit is 25,000.')).toBeVisible();
  await expect(page.getByLabel('Net amount')).toHaveAttribute('aria-invalid', 'true');
});

test('edits reference data and uses it everywhere', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Reference data' }).click();
  await page.getByRole('button', { name: 'Edit Standard rate' }).click();
  await page.getByRole('textbox', { name: 'Percent' }).fill('25');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: /STD/ })).toContainText('25');
  await page.getByRole('link', { name: 'Invoices' }).click();
  await page.getByRole('link', { name: 'New invoice' }).click();
  await expect(page.getByLabel('Tax rate')).toContainText('Standard rate, 25%');
});

test('a number that is missing or unreadable is not saved', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Reference data' }).click();
  for (const text of ['', '22,5']) {
    await page.getByRole('button', { name: 'Edit Standard rate' }).click();
    await page.getByRole('textbox', { name: 'Percent' }).fill(text);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Enter a name and a valid number.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('row', { name: /STD/ })).toContainText('20');
  }
});

test('visitors do not see each other’s changes', async ({ page, browser, baseURL }) => {
  await signIn(page);
  const other = await (await browser.newContext({ baseURL: baseURL! })).newPage();
  await signIn(other);
  await changeOnServer(page, 'payment-methods');
  for (const [visitor, label] of [
    [page, 'SEPA instant transfer'],
    [other, 'SEPA credit transfer'],
  ] as const) {
    await visitor.goto('/reference');
    await visitor.getByRole('button', { name: /Payment methods/ }).click();
    await expect(visitor.getByRole('cell', { name: label, exact: true })).toBeVisible();
  }
  await other.context().close();
});

test('restores the initial data', async ({ page }) => {
  await signIn(page);
  await changeOnServer(page, 'tax-rates');
  await page.goto('/lab');
  await page.getByRole('button', { name: 'Restore demo data' }).click();
  await expect(page.getByText('back to their initial state')).toBeVisible();
  await page.goto('/reference');
  await expect(page.getByRole('row', { name: /STD/ })).toContainText('20');
});

test('signing out removes everything from the screen', async ({ page }) => {
  await signIn(page);
  const ended = page.waitForResponse(
    (response) => response.request().method() === 'DELETE' && response.url().endsWith('/session'),
  );
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: /Mira Osei/ })).toBeVisible();
  await expect(page.getByText('HN-2026')).toHaveCount(0);
  // The screen is cleared first. Leaving the page now would cancel the request.
  await ended;
  await page.goto('/lab');
  await expect(page.getByRole('button', { name: /Mira Osei/ })).toBeVisible();
});

test('auditors read but do not write', async ({ page }) => {
  await signIn(page, 'Mira Osei');
  await expect(page.getByRole('link', { name: 'New invoice' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Reference data' }).click();
  await expect(page.getByRole('button', { name: /Cost centers/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
});

test('entries of another organization or role cannot be edited', async ({ page }) => {
  // Tomas is an accountant at Halden Nordic. The interface shows him nothing else.
  await signIn(page, 'Tomas Berg');
  const edit = async (path: string, data: object) => {
    const url = `${originOf(page)}/api/reference-admin/${path}`;
    return (await page.context().request.put(url, { data })).status();
  };
  expect(await edit('departments/I-FIN', { label: 'Taken over', active: false })).toBe(404);
  const limit = { label: 'Finance manager', active: true, limit: 1 };
  expect(await edit('approval-limits/manager', limit)).toBe(404);
  expect(await edit('departments/N-FIN', { label: 'Finance', active: true })).toBe(204);
  expect(await edit('approval-limits/accountant', { ...limit, label: 'Accountant' })).toBe(204);
});

test('invoices created at the same moment get numbers of their own', async ({ page }) => {
  await signIn(page);
  const data = await invoiceRequest(page);
  const responses = await Promise.all(
    Array.from({ length: 12 }, () =>
      page.context().request.post(`${originOf(page)}/api/invoices`, { data }),
    ),
  );
  expect(responses.map((response) => response.status())).toEqual(Array(12).fill(201));
  const invoices = (await Promise.all(responses.map((response) => response.json()))) as {
    number: string;
  }[];
  expect(new Set(invoices.map(({ number }) => number)).size).toBe(12);
});

test('refuses amounts that round to nothing and dates that do not exist', async ({ page }) => {
  await signIn(page);
  const create = async (changes: Record<string, unknown>) => {
    const data = await invoiceRequest(page, changes);
    return page.context().request.post(`${originOf(page)}/api/invoices`, { data });
  };
  for (const changes of [
    { net: '0.001' },
    { issuedOn: '2026-02-30' },
    { issuedOn: '9999-99-99' },
  ]) {
    expect((await create(changes)).status(), JSON.stringify(changes)).toBe(422);
  }
  const smallest = await create({ net: '0.005', issuedOn: '2028-02-29' });
  expect(smallest.status()).toBe(201);
  expect(await smallest.json()).toMatchObject({ net: '0.01', issuedOn: '2028-02-29' });
});

test('input that cannot be repeated as JSON is refused, not answered with a server error', async ({
  request,
}) => {
  // Python reads NaN and Infinity, although they are no JSON. A buffer is sent as it is.
  for (const body of ['{"userId": NaN}', '{"userId": Infinity}', '{"userId": 5}']) {
    const response = await request.post('/api/session', {
      data: Buffer.from(body),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(response.status(), body).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: 'validation' } });
  }
});

test('a cookie that is not a latency does not break the API', async ({ request }) => {
  for (const value of ['9'.repeat(5000), '-5', '१२', 'soon']) {
    const response = await request.get('/api/config', {
      headers: { Cookie: `halden_latency=${encodeURIComponent(value)}` },
    });
    expect(response.status(), value.slice(0, 10)).toBe(200);
    expect(await response.json()).toMatchObject({ latencyMs: 0 });
  }
});

test('simulated latency applies to API requests and is announced', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Performance Lab' }).click();
  await page.getByLabel('Simulated latency per API request').selectOption('150');
  await expect(page.getByText('Simulated latency: 150 ms per API request')).toBeVisible();
  const started = Date.now();
  await page.context().request.get(`${new URL(page.url()).origin}/api/users`);
  expect(Date.now() - started).toBeGreaterThanOrEqual(150);
});

test('has an icon for every browser', async ({ request }) => {
  const page = await (await request.get('/')).text();
  for (const icon of ['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png']) {
    expect(page).toContain(`href="${icon}"`);
    // An unknown address is answered with the page itself, so the status says nothing.
    expect((await request.get(icon)).headers()['content-type']).toMatch(/^image\//);
  }
});

test('of all scripts from outside, only the one of the analytics may run', async ({ page }) => {
  const script = {
    contentType: 'text/javascript',
    body: 'document.title = location.host + " ran";',
  };
  await page.route('https://static.cloudflareinsights.com/**', (route) => route.fulfill(script));
  await page.route('https://example.com/**', (route) => route.fulfill(script));
  await page.goto('/');
  await expect(page.addScriptTag({ url: 'https://example.com/a.js' })).rejects.toThrow();
  await expect(page).not.toHaveTitle(/ran$/);
  await page.addScriptTag({ url: 'https://static.cloudflareinsights.com/beacon.min.js/v1' });
  await expect(page).toHaveTitle(/ran$/);
});

test('has no accessibility violations', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Ines Duarte/ })).toBeVisible();
  const check = async () => {
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)])).toEqual([]);
  };
  await check();
  await signIn(page);
  for (const path of ['/invoices', '/invoices/new', '/reference', '/lab']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForTimeout(300);
    await check();
  }
});
