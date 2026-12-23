/**
 * Measures both demo applications in Chromium. See docs/benchmarks.md for the method.
 *
 *   node benchmarks/client.mjs [--runs 20] [--out benchmarks/results/client.json]
 */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { environment, root, startApp, startHttp2Proxy, summarize } from './lib.mjs';

const { values: options } = parseArgs({
  options: {
    runs: { type: 'string', default: '20' },
    out: { type: 'string', default: join(root, 'benchmarks/results/client.json') },
  },
});
const RUNS = Number(options.runs);

/** `latency` is the round trip added to each request by Chromium's network emulation. */
const PROFILES = {
  'No added latency': null,
  'Office, 40 ms, 50 Mbit/s': { latency: 40, down: 50, up: 20 },
  'Mobile, 150 ms, 4 Mbit/s': { latency: 150, down: 4, up: 1.5 },
};
const STALE = ['tax-rates', 'expense-categories', 'payment-terms'];
const TABS = 4;

const APPS = {
  baseline: { port: 8301, tls: 8311 },
  optimized: { port: 8302, tls: 8312 },
};

const servers = await Promise.all(
  Object.entries(APPS).map(([name, { port }]) => startApp(name, port)),
);
const proxies = await Promise.all(
  Object.values(APPS).map(({ port, tls }) => startHttp2Proxy(tls, port)),
);
const browser = await chromium.launch();
const results = [];

const isReference = (url) => /\/api\/(reference|synclith)\//.test(url);

async function open(name, protocol, profile) {
  const { port, tls } = APPS[name];
  const origin = protocol === 'h2' ? `https://localhost:${tls}` : `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: /Ines Duarte/ }).click();
  await page.getByText('HN-2026-0046').waitFor();
  await emulate(page, profile);
  const post = async (path, data) => {
    const response = await context.request.post(`${origin}/api${path}`, { data });
    if (!response.ok()) throw new Error(`${path}: ${response.status()}`);
  };
  return { name, context, page, post };
}

async function emulate(page, profile) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  const throughput = (megabits) => (megabits * 1e6) / 8;
  await session.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: profile?.latency ?? 0,
    downloadThroughput: profile ? throughput(profile.down) : -1,
    uploadThroughput: profile ? throughput(profile.up) : -1,
  });
}

/** The application measures itself; this waits for the entry that belongs to `action`. */
async function measureRun({ page }, action) {
  let socketBytes = 0;
  const onSocket = (socket) => {
    const count = ({ payload }) => (socketBytes += Buffer.byteLength(payload));
    socket.on('framereceived', count);
    socket.on('framesent', count);
  };
  page.on('websocket', onSocket);
  const previous = await page.evaluate(() => sessionStorage.getItem('halden:runs'));
  await action();
  await page.waitForFunction(
    (before) => {
      const now = sessionStorage.getItem('halden:runs');
      return now !== null && now !== before;
    },
    previous,
    { polling: 25 },
  );
  page.off('websocket', onSocket);
  const runs = JSON.parse(await page.evaluate(() => sessionStorage.getItem('halden:runs')));
  return { ...runs[0], socketBytes };
}

const deleteCache = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.deleteDatabase('synclith:halden');
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      }),
  );

/** Every scenario prepares its state and then triggers exactly one measured load. */
const LOADS = {
  'Empty cache': async (app) => {
    await deleteCache(app.page);
    return measureRun(app, () => app.page.reload());
  },
  'Everything current': (app) => measureRun(app, () => app.page.reload()),
  [`${STALE.length} of 15 changed`]: async (app) => {
    // Leave the page first, or the notification would update the cache in advance.
    const url = app.page.url();
    await app.page.goto('/favicon.svg');
    await app.post('/lab/changes', { datasets: STALE });
    return measureRun(app, () => app.page.goto(url));
  },
  'Signing in again': async (app) => {
    await app.page.getByRole('button', { name: 'Sign out' }).click();
    const user = app.page.getByRole('button', { name: /Ines Duarte/ });
    await user.waitFor();
    return measureRun(app, () => user.click());
  },
};

async function measureLoads(protocol, profileName, runs) {
  const apps = await Promise.all(
    Object.keys(APPS).map((name) => open(name, protocol, PROFILES[profileName])),
  );
  for (const [scenario, load] of Object.entries(LOADS)) {
    const samples = { baseline: [], optimized: [] };
    await load(apps[0]);
    await load(apps[1]);
    // Taking turns exposes both applications to the same background noise.
    for (let i = 0; i < runs; i += 1) {
      for (const app of apps) samples[app.name].push(await load(app));
    }
    for (const [app, list] of Object.entries(samples)) {
      const row = {
        kind: 'load',
        app,
        protocol,
        profile: profileName,
        scenario,
        readyMs: summarize(list.map((run) => run.readyMs)),
        dataMs: summarize(list.map((run) => run.dataMs)),
        verifiedMs: summarize(list.map((run) => run.verifiedMs)),
        requests: summarize(list.map((run) => run.requests)),
        bytes: summarize(list.map((run) => run.bytes)),
        socketBytes: summarize(list.map((run) => run.socketBytes)),
        downloaded: summarize(list.map((run) => run.downloaded)),
      };
      results.push(row);
      console.log(
        `${protocol} | ${profileName} | ${scenario} | ${app}: ready ${row.readyMs.median}/${row.readyMs.p95} ms, ` +
          `verified ${row.verifiedMs.median} ms, ${row.requests.median} requests, ${row.bytes.median} B`,
      );
    }
  }
  await Promise.all(apps.map(({ context }) => context.close()));
}

/**
 * Time from the commit until the new text is in the document. The change is requested from
 * outside of the browser, so the emulated latency affects only what the application does.
 * Both clocks are the clock of this computer.
 */
async function measureNotifications(profileName, runs) {
  const app = await open('optimized', 'h2', PROFILES[profileName]);
  await app.page.getByText('Reference data in sync').waitFor();
  const latencies = [];
  for (let i = 0; i < runs; i += 1) {
    await app.page.evaluate(() => {
      const read = () => document.querySelector('tbody')?.textContent ?? '';
      const before = read();
      window.changedAt = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (read() === before) return;
          observer.disconnect();
          resolve(performance.timeOrigin + performance.now());
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      });
    });
    await app.post('/lab/changes', { datasets: ['transaction-statuses'] });
    const committedAt = performance.timeOrigin + performance.now();
    latencies.push((await app.page.evaluate(() => window.changedAt)) - committedAt);
    await app.page.waitForTimeout(60);
  }
  await app.context.close();
  const row = { kind: 'notification', profile: profileName, latencyMs: summarize(latencies) };
  results.push(row);
  console.log(`Notification | ${profileName}: ${row.latencyMs.median}/${row.latencyMs.p95} ms`);
}

/** Cuts the connection, changes data, reconnects, and waits for the interface to catch up. */
async function measureRecovery(profileName, runs) {
  const app = await open('optimized', 'h2', PROFILES[profileName]);
  await app.page.goto('/lab');
  await app.page.getByText('Reference data in sync').waitFor();
  const latencies = [];
  const requests = [];
  for (let i = 0; i < runs; i += 1) {
    const before = await app.page.evaluate(() => sessionStorage.getItem('halden:outcomes'));
    await app.page.locator('[data-scenario="missed-change"] button').click();
    await app.page.waitForFunction(
      (previous) => sessionStorage.getItem('halden:outcomes') !== previous,
      before,
      { polling: 25 },
    );
    const outcomes = JSON.parse(
      await app.page.evaluate(() => sessionStorage.getItem('halden:outcomes')),
    );
    const text = Object.fromEntries(outcomes)['missed-change'].lines.join(' ');
    latencies.push(Number(/([\d.,]+) ms after reconnecting/.exec(text)[1].replace(',', '')));
    requests.push(Number(/(\d+) reference request/.exec(text)[1]));
  }
  await app.context.close();
  const row = {
    kind: 'recovery',
    profile: profileName,
    latencyMs: summarize(latencies),
    requests: summarize(requests),
  };
  results.push(row);
  console.log(
    `Recovery | ${profileName}: ${row.latencyMs.median}/${row.latencyMs.p95} ms, ${row.requests.median} requests`,
  );
}

/** Requests of all tabs together: opened at once, and after one change. */
async function measureTabs(name, runs) {
  const samples = { opening: [], openingBytes: [], change: [] };
  for (let i = 0; i < runs; i += 1) {
    const app = await open(name, 'h2', null);
    const { context } = app;
    await deleteCache(app.page);
    await app.page.close();
    const pages = await Promise.all(Array.from({ length: TABS }, () => context.newPage()));
    let count = 0;
    let bytes = 0;
    for (const page of pages) {
      page.on('requestfinished', async (request) => {
        if (!isReference(request.url())) return;
        count += 1;
        const sizes = await request.sizes();
        bytes += sizes.responseBodySize + sizes.responseHeadersSize;
      });
    }
    await Promise.all(pages.map((page) => page.goto('/invoices')));
    await Promise.all(pages.map((page) => page.getByText('HN-2026-0046').waitFor()));
    await pages[0].waitForTimeout(400);
    samples.opening.push(count);
    samples.openingBytes.push(bytes);
    count = 0;
    await app.post('/lab/changes', { datasets: ['transaction-statuses'] });
    await pages[0].waitForTimeout(700);
    samples.change.push(count);
    await context.close();
  }
  const row = {
    kind: 'tabs',
    app: name,
    tabs: TABS,
    openingRequests: summarize(samples.opening),
    openingBytes: summarize(samples.openingBytes),
    changeRequests: summarize(samples.change),
  };
  results.push(row);
  console.log(
    `Tabs | ${name}: ${row.openingRequests.median} requests to open ${TABS}, ${row.changeRequests.median} after a change`,
  );
}

try {
  for (const profile of Object.keys(PROFILES)) await measureLoads('h2', profile, RUNS);
  await measureLoads('http/1.1', 'Office, 40 ms, 50 Mbit/s', RUNS);
  for (const profile of Object.keys(PROFILES)) {
    await measureNotifications(profile, RUNS);
    await measureRecovery(profile, Math.max(3, Math.round(RUNS / 2)));
  }
  for (const name of Object.keys(APPS)) await measureTabs(name, Math.max(3, Math.round(RUNS / 4)));
  const report = {
    environment: environment({ browser: `Chromium ${browser.version()}`, runs: RUNS }),
    results,
  };
  writeFileSync(options.out, `${JSON.stringify(report, null, 1)}\n`);
  console.log(`Written to ${options.out}`);
} finally {
  await browser.close();
  for (const proxy of proxies) proxy.close();
  for (const server of servers) server.kill();
}
process.exit(0);
