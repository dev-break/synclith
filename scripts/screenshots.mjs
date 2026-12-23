// Takes the screenshots used in the documentation from the running application.
// Needs a production build: npm run build && node scripts/screenshots.mjs
import { chromium } from '@playwright/test';
import { join } from 'node:path';
import { root, startApp } from '../benchmarks/lib.mjs';

const server = await startApp('optimized', 8501);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    baseURL: 'http://127.0.0.1:8501',
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const shot = (name) =>
    page.screenshot({ path: join(root, 'docs/images', `${name}.png`), animations: 'disabled' });
  await page.goto('/');
  await page.getByRole('button', { name: /Ines Duarte/ }).click();
  await page.getByText('HN-2026-0046').waitFor();
  await page.getByText('Reference data in sync').waitFor();
  await shot('invoices');

  await page.goto('/lab');
  await page.getByText('Reference data in sync').waitFor();
  await page.locator('[data-scenario="reload"] button').click();
  await page.locator('[data-scenario="reload"] .outcome').waitFor();
  await page.waitForTimeout(300);
  await shot('lab');

  await page.locator('[data-scenario="stale-operation"] button').click();
  await page.getByText('5,760.00 NOK').waitFor();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await page.getByText('is now 22%').waitFor();
  await shot('refused');
} finally {
  await browser.close();
  server.kill();
}
process.exit(0);
