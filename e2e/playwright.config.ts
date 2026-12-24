import { defineConfig } from '@playwright/test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const local = join(root, '.venv/bin/python');
const python = process.env['SYNCLITH_PYTHON'] ?? (existsSync(local) ? local : 'python3');
const data = mkdtempSync(join(tmpdir(), 'halden-'));

/** Both applications in their production builds, each with an empty database. */
const serve = (name: 'baseline' | 'optimized', port: number) => ({
  command: `"${python}" -m uvicorn --app-dir apps/${name}/server main:app --port ${port} --log-level warning`,
  cwd: root,
  url: `http://127.0.0.1:${port}/healthz`,
  env: {
    DATABASE_PATH: join(data, `${name}.db`),
    STATIC_DIR: join(root, `apps/${name}/web/dist`),
  },
});

const BROWSERS = ['chromium', 'firefox', 'webkit'] as const;
/** All of them, or the one in SYNCLITH_BROWSER. */
const browsers = BROWSERS.filter((name) => name === (process.env['SYNCLITH_BROWSER'] || name));
if (browsers.length === 0)
  throw new Error(`SYNCLITH_BROWSER has to be one of ${BROWSERS.join(', ')}`);

/**
 * Every example of a frontend with every example of a server. The examples have one database for
 * everybody, so each browser gets servers of its own.
 */
const combinations = browsers
  .flatMap((browserName) =>
    (['vue', 'react'] as const).flatMap((web) =>
      (['python', 'node'] as const).map((server) => ({
        name: `${web}-${server}-${browserName}`,
        browserName,
        web,
        server,
      })),
    ),
  )
  .map((combination, index) => ({ ...combination, port: 8211 + index }));
const serveExample = ({ name, web, server, port }: (typeof combinations)[number]) => ({
  command:
    server === 'python'
      ? `"${python}" -m uvicorn --app-dir examples/python server:app --port ${port} --log-level warning`
      : `"${process.execPath}" examples/node/server.ts`,
  cwd: root,
  url: `http://127.0.0.1:${port}/`,
  env: {
    PORT: String(port),
    DATABASE_PATH: join(data, `${name}.db`),
    STATIC_DIR: join(root, `examples/${web}/dist`),
  },
});

export default defineConfig({
  testDir: '.',
  outputDir: '../test-results',
  fullyParallel: true,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  workers: process.env['CI'] ? 2 : 5,
  timeout: 30_000,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { trace: 'retain-on-failure', viewport: { width: 1360, height: 900 } },
  projects: [
    // The patterns are matched against the whole path. Without the file name in them, a
    // checkout in a folder called "synclith-baseline" would run no test of one project at all.
    ...browsers.flatMap((browserName) => [
      {
        name: `optimized-${browserName}`,
        use: { baseURL: 'http://127.0.0.1:8202', browserName },
        testIgnore: /(baseline|examples)\.spec\.ts$/,
      },
      // The baseline does without the library, so one browser is enough.
      ...(browserName === 'chromium'
        ? [
            {
              name: `baseline-${browserName}`,
              use: { baseURL: 'http://127.0.0.1:8201', browserName },
              testIgnore: /(optimized|examples)\.spec\.ts$/,
            },
          ]
        : []),
    ]),
    ...combinations.map(({ name, browserName, port }) => ({
      name,
      use: { baseURL: `http://127.0.0.1:${port}`, browserName },
      testMatch: /examples\.spec\.ts$/,
    })),
  ],
  webServer: [serve('baseline', 8201), serve('optimized', 8202), ...combinations.map(serveExample)],
});
