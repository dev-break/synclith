import type { Page, Request } from '@playwright/test';
import { expect } from '@playwright/test';

export async function signIn(page: Page, name = 'Ines Duarte'): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();
  await expect(page.getByText('HN-2026-0046')).toBeVisible();
}

export const inSync = (page: Page) =>
  expect(page.getByText('Reference data in sync')).toBeVisible();

/** Collects requests for reference data from now on. */
export function watchReference(...pages: Page[]): Request[] {
  const requests: Request[] = [];
  for (const page of pages) {
    page.on('request', (request) => {
      if (/\/api\/(reference|synclith)\//.test(request.url())) requests.push(request);
    });
  }
  return requests;
}

export const knownVersions = (request: Request) =>
  (request.postDataJSON() as { known: Record<string, string | null> }).known;

/** Changes data on the server on behalf of somebody else in the same workspace. */
export async function changeOnServer(page: Page, ...datasets: string[]): Promise<void> {
  const response = await page
    .context()
    .request.post(`${new URL(page.url()).origin}/api/lab/changes`, {
      data: { datasets },
    });
  expect(response.status()).toBe(204);
}

export const originOf = (page: Page) => new URL(page.url()).origin;

/** A valid request for a new invoice, with the versions the Synclith demo asks for. */
export async function invoiceRequest(
  page: Page,
  changes: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  // The baseline application has no manifest and expects no versions.
  const manifest = await page.context().request.get(`${originOf(page)}/api/synclith/manifest`);
  const versions = manifest.ok()
    ? ((await manifest.json()) as { versions: Record<string, string> }).versions
    : {};
  return {
    documentType: 'INV',
    customer: 'C1001',
    category: 'SOFT',
    department: 'N-FIN',
    paymentMethod: 'SEPA',
    paymentTerms: 'D30',
    currency: 'EUR',
    issuedOn: '2026-12-01',
    net: '100',
    taxCode: 'STD',
    shownTaxPercent: 20,
    versions,
    ...changes,
  };
}

export async function fillInvoice(page: Page): Promise<void> {
  await page.goto('/invoices/new');
  await page.getByLabel('Customer').selectOption({ label: 'Aldermoor Shipping' });
  await page.getByLabel('Category').selectOption({ label: 'Software and hosting' });
  await page.getByLabel('Department').selectOption({ label: 'Finance' });
  await page.getByLabel('Net amount').fill('1000');
}

/**
 * Waits until so many datasets are in the storage of the browser. The screen does not wait for that,
 * and a test that leaves the page earlier interrupts it. What is missing then is downloaded again.
 */
export const inStorage = (page: Page, count: number) =>
  expect
    .poll(() =>
      page.evaluate(async () => {
        const found = (await indexedDB.databases()).find(({ name }) =>
          name?.startsWith('synclith:'),
        );
        if (!found) return 0;
        return new Promise<number>((resolve, reject) => {
          const opening = indexedDB.open(found.name!);
          opening.onerror = () => reject(opening.error);
          opening.onsuccess = () => {
            const counting = opening.result.transaction('data').objectStore('data').count();
            counting.onerror = () => reject(counting.error);
            counting.onsuccess = () => {
              opening.result.close();
              resolve(counting.result);
            };
          };
        });
      }),
    )
    .toBe(count);

/** Everything the browser has stored for this origin, as text. */
export const storedData = (page: Page) =>
  page.evaluate(async () => {
    const dump: unknown[] = [{ ...localStorage }];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const store of db.objectStoreNames) {
        dump.push(
          await new Promise((resolve) => {
            const request = db.transaction(store).objectStore(store).getAll();
            request.onsuccess = () => resolve({ store, rows: request.result });
          }),
        );
      }
      db.close();
    }
    return JSON.stringify(dump);
  });
