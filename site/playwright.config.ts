import { defineConfig } from '@playwright/test';

// Runs against the production build, or against a server that is already running, for
// example the container: SITE_URL=http://localhost:8082
const address = process.env['SITE_URL'] ?? 'http://localhost:4180';

export default defineConfig({
  testDir: 'test',
  outputDir: 'test-results',
  fullyParallel: true,
  forbidOnly: Boolean(process.env['CI']),
  workers: process.env['CI'] ? 2 : 5,
  reporter: 'list',
  use: { baseURL: address, locale: 'en-US', trace: 'retain-on-failure' },
  ...(process.env['SITE_URL']
    ? {}
    : {
        webServer: {
          command: 'npx vitepress preview --port 4180',
          url: address,
          cwd: import.meta.dirname,
        },
      }),
});
