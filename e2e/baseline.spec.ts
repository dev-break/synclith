import { expect, test } from '@playwright/test';
import { changeOnServer, fillInvoice, signIn, watchReference } from './helpers.js';

test('downloads every dataset again on each page load', async ({ page }) => {
  await signIn(page);
  const requests = watchReference(page);
  await page.reload();
  await expect(page.getByText('HN-2026-0046')).toBeVisible();
  expect(requests).toHaveLength(15);
});

test('does not notice changes until the next load', async ({ page }) => {
  await signIn(page);
  await changeOnServer(page, 'transaction-statuses');
  await page.waitForTimeout(1500);
  await expect(page.getByText('Sent to customer')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('cell', { name: 'Sent to customer' }).first()).toBeVisible();
});

test('recovers from a refused operation by loading everything', async ({ page }) => {
  await signIn(page);
  await fillInvoice(page);
  await changeOnServer(page, 'tax-rates');
  const requests = watchReference(page);
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('Standard rate: 20% is now 22%.')).toBeVisible();
  expect(requests).toHaveLength(15);
  await page.getByRole('button', { name: 'Create with current data' }).click();
  await expect(page.getByText('Total 1,220.00 NOK at 22% tax')).toBeVisible();
});

test('loading everything again keeps what the user has chosen', async ({ page }) => {
  await signIn(page);
  await fillInvoice(page);
  await page.getByLabel('Currency').selectOption('EUR');
  await changeOnServer(page, 'tax-rates');
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByText('Standard rate: 20% is now 22%.')).toBeVisible();
  await expect(page.getByLabel('Currency')).toHaveValue('EUR');
});

test('a refresh works after a change of role has withdrawn datasets', async ({ page }) => {
  await signIn(page);
  await page.goto('/lab');
  for (const id of ['change-role', 'force-refresh']) {
    const scenario = page.locator(`[data-scenario="${id}"]`);
    await scenario.getByRole('button').click();
    await expect(scenario.getByRole('status')).toBeVisible({ timeout: 15_000 });
  }
  await expect(page.getByText('Reference data loaded')).toBeVisible();
});

for (const scenarios of [
  ['navigation', 'force-refresh', 'change-one', 'change-several', 'change-role'],
  ['switch-user', 'sign-in-again', 'reload', 'first-visit'],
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

test('scenarios that need a notification channel are disabled', async ({ page }) => {
  await signIn(page);
  await page.goto('/lab');
  await expect(page.locator('[data-scenario="missed-change"] button')).toBeDisabled();
});
