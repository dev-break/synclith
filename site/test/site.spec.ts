import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

const TITLES = {
  en: 'Reference data. Always in sync.',
  ru: 'Справочники всегда актуальны',
  kk: 'Анықтамалықтар әрқашан өзекті',
};

const heading = (page: Page) => page.getByRole('heading', { level: 1 });

test.describe('language', () => {
  for (const [locale, language, path] of [
    ['en-US', 'en', '/'],
    ['ru-RU', 'ru', '/ru/'],
    ['kk-KZ', 'kk', '/kk/'],
    ['de-DE', 'en', '/'],
  ] as const) {
    test(`a browser in ${locale} gets ${language}`, async ({ browser, baseURL }) => {
      const context = await browser.newContext({ locale, baseURL: baseURL! });
      const page = await context.newPage();
      await page.goto('/');
      await expect(heading(page)).toHaveText(TITLES[language]);
      expect(new URL(page.url()).pathname).toBe(path);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await context.close();
    });
  }

  test('the first supported language in the list of the browser wins', async ({ page }) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'kk-KZ', 'ru', 'en'] }),
    );
    await page.goto('/');
    await expect(heading(page)).toHaveText(TITLES.kk);
  });

  test('deep links keep their page, query and section', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ locale: 'ru-RU', baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/docs/security?from=mail#contexts');
    await expect(heading(page)).toContainText('Безопасность');
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
      '/ru/docs/security?from=mail',
    );
    await expect(page.locator('#contexts')).toBeInViewport();
    await context.close();
  });

  test('a language in the address is respected', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ locale: 'ru-RU', baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/kk/docs/client');
    await expect(page.locator('html')).toHaveAttribute('lang', 'kk');
    await context.close();
  });

  test('the choice in the menu is remembered', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ locale: 'ru-RU', baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/docs/client');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await page.getByRole('button', { name: 'Сменить язык' }).first().hover();
    await page.getByRole('link', { name: 'English' }).first().click();
    await expect(page).toHaveURL(/^[^/]+\/\/[^/]+\/docs\/client/);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.goto('/');
    await expect(heading(page)).toHaveText(TITLES.en);
    await context.close();
  });
});

test.describe('live stage', () => {
  const open = async (page: Page) => {
    await page.goto('/');
    await page.locator('.stage').scrollIntoViewIfNeeded();
    const tabs = page.locator('.stage article');
    // The page arrives with everything in place. Wait until the real thing has started.
    await expect(page.locator('.story')).toContainText('Tab 2 takes the result', {
      timeout: 10_000,
    });
    await expect(tabs.nth(0)).toContainText('Up to date', { timeout: 10_000 });
    await expect(tabs.nth(1)).toContainText('Up to date', { timeout: 10_000 });
    return tabs;
  };
  const pick = (page: Page, list: string, value: string) =>
    page.getByRole('radiogroup', { name: list }).getByRole('radio', { name: value }).check();

  test('a change reaches both tabs with one request', async ({ page }) => {
    const tabs = await open(page);
    const cost = page.locator('.cost');
    await expect(cost).toHaveText('Requests: 1. Downloaded: 3 of 3 values.');
    await pick(page, 'Payment term', '45 days');
    await expect(tabs.nth(0)).toContainText('45 days');
    await expect(tabs.nth(1)).toContainText('45 days');
    await expect(cost).toHaveText('Requests: 1. Downloaded: 1 of 3 values.');
    await expect(page.locator('.story li p')).toHaveText([
      'On the server, “Payment term” is now 45 days.',
      'The server tells both tabs that there is version 2.',
      'Tab 1 downloads only what has changed.',
      'Tab 2 takes the result from the other tab, without a request.',
    ]);
  });

  test('changes in quick succession make one story', async ({ page }) => {
    const tabs = await open(page);
    await pick(page, 'Tax rate', '24%');
    await page.waitForTimeout(900);
    await pick(page, 'Discount', '15%');
    for (const tab of [tabs.nth(0), tabs.nth(1)]) {
      await expect(tab).toContainText('24%');
      await expect(tab).toContainText('15%');
      await expect(tab).toContainText('Up to date');
    }
    const steps = page.locator('.story li p');
    await expect(steps.first()).toHaveText('On the server, “Discount” is now 15%.');
    await expect(steps).toHaveCount(4);
  });

  test('a change made while disconnected arrives after reconnecting', async ({ page }) => {
    const tabs = await open(page);
    const connection = page.getByRole('switch', { name: 'Connection' });
    const icon = page.locator('.broken-link');
    await expect(icon).toHaveCSS('opacity', '0');
    await connection.click();
    await expect(connection).not.toBeChecked();
    await expect(icon).toHaveCSS('opacity', '1');
    await expect(tabs.nth(0)).toContainText('No connection');
    await pick(page, 'Discount', '10%');
    await expect(page.locator('.story')).toContainText('cannot hear about it yet');
    await page.waitForTimeout(1500);
    await expect(tabs.nth(0)).toContainText('5%');
    await connection.click();
    await expect(icon).toHaveCSS('opacity', '0');
    await expect(tabs.nth(0)).toContainText('10%');
    await expect(tabs.nth(1)).toContainText('10%');
  });

  test('a reloaded tab shows its cache without downloading', async ({ page }) => {
    const tabs = await open(page);
    // Any interaction cancels the change that is shown to visitors who only watch.
    await page.getByRole('button', { name: 'Reload tab 1' }).click();
    await expect(tabs.nth(0)).toContainText('20%');
    await expect(page.locator('.story')).toContainText('Nothing has changed');
    await expect(page.locator('.cost')).toHaveText('Requests: 1. Downloaded: 0 of 3 values.');
  });
});

test('the comparison shows what was measured', async ({ page, request }) => {
  await page.goto('/');
  const race = page.locator('.race');
  await race.getByLabel('Network').selectOption({ label: 'Office, HTTP/1.1' });
  await race.getByLabel('Situation').selectOption({ label: 'First visit' });
  await expect(race).toContainText('hardly a difference');
  await expect(race.locator('.without dd').first()).toHaveText('15');
  await expect(race.locator('.with dd').first()).toHaveText('1');
  expect((await request.get('/docs/benchmarks')).ok()).toBe(true);
});

test.describe('the packages', () => {
  const PACKAGES = [
    ['Vue', 'npm install synclith @synclith/vue', '/client#vue', 'npm', '@synclith/vue'],
    ['React', 'npm install synclith @synclith/react', '/client#react', 'npm', '@synclith/react'],
    ['TypeScript', 'npm install synclith', '/client', 'npm', 'synclith'],
    ['Node.js', 'npm install @synclith/server', '/server-node', 'npm', '@synclith/server'],
    ['Python', 'pip install synclith', '/server', 'PyPI', 'synclith'],
  ] as const;
  const REGISTRIES = {
    npm: 'https://www.npmjs.com/package/',
    PyPI: 'https://pypi.org/project/',
  };
  const packages = (page: Page) => page.locator('.packages');

  test('say what to type, and lead to the guide and the registry', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    const tabs = packages(page).getByRole('tab');
    await expect(tabs).toHaveText(PACKAGES.map(([name]) => name));
    for (const [name, command, guide, registry, id] of PACKAGES) {
      await tabs.filter({ hasText: name }).click();
      // Exactly one, and it belongs to the tab.
      const panel = packages(page).getByRole('tabpanel');
      await expect(panel).toHaveAccessibleName(name);
      await expect(panel.locator('code')).toHaveText(command);
      const [read, download] = [panel.getByRole('link').first(), panel.getByRole('link').last()];
      await expect(read).toHaveAttribute('href', `/docs${guide}`);
      await expect(download).toHaveText(new RegExp(`^${registry} \\d+\\.\\d+\\.\\d+$`));
      const address = `${REGISTRIES[registry]}${id}`;
      expect((await download.getAttribute('href'))!.replace(/\/$/, '')).toBe(address);
      await panel.getByRole('button', { name: `Copy “${command}”` }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toHaveCount(1);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    }
  });

  test('lead to sections that exist, in every language', async ({ page }) => {
    for (const prefix of ['/', '/ru/', '/kk/']) {
      for (const [index, [, , guide]] of PACKAGES.entries()) {
        await page.goto(prefix);
        await packages(page).getByRole('tab').nth(index).click();
        await packages(page).getByRole('tabpanel').getByRole('link').first().click();
        await expect(page).toHaveURL(new RegExp(`${prefix}docs${guide}$`));
        const [, section] = guide.split('#');
        if (section) await expect(page.locator(`h2#${section}`)).toBeInViewport();
        else await expect(heading(page)).toBeVisible();
      }
    }
  });

  test('can be chosen with the keyboard', async ({ page }) => {
    await page.goto('/');
    const selected = packages(page).getByRole('tab', { selected: true });
    await selected.focus();
    for (const [key, name] of [
      ['ArrowRight', 'React'],
      ['End', 'Python'],
      ['ArrowRight', 'Vue'],
      ['ArrowLeft', 'Python'],
      ['Home', 'Vue'],
    ] as const) {
      await page.keyboard.press(key);
      await expect(selected).toHaveText(name);
      await expect(selected).toBeFocused();
    }
    // With a modifier, the key belongs to the browser.
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Home');
    await page.evaluate(() => {
      const press = { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true };
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', press));
    });
    await expect(selected).toHaveText('Vue');
    // The next stop is in the panel, and not another tab.
    await page.keyboard.press('Tab');
    await expect(packages(page).getByRole('button', { name: /^Copy/ })).toBeFocused();
  });

  test('fit on small screens, whichever is chosen', async ({ page }) => {
    for (const path of ['/', '/ru/', '/kk/']) {
      await page.goto(path);
      for (const width of [320, 375, 768]) {
        await page.setViewportSize({ width, height: 800 });
        const heights = new Set<number>();
        for (const tab of await packages(page).getByRole('tab').all()) {
          await tab.click();
          const cut = await packages(page).evaluate((element) => [
            document.documentElement.scrollWidth - innerWidth,
            ...[...element.querySelectorAll('code')].map(
              (code) => code.scrollWidth - code.clientWidth,
            ),
          ]);
          expect(Math.max(...cut), `${path} at ${width}`).toBeLessThanOrEqual(0);
          heights.add((await packages(page).boundingBox())!.height);
          if (path !== '/') continue;
          const { violations } = await new AxeBuilder({ page }).include('.packages').analyze();
          expect(violations.map(({ id, nodes }) => [width, id, nodes[0]?.html])).toEqual([]);
        }
        // The page does not jump.
        expect(heights.size).toBe(1);
      }
    }
  });

  test('have a logo each, and show which one is chosen', async ({ page }) => {
    await page.goto('/');
    for (const forcedColors of ['none', 'active'] as const) {
      await page.emulateMedia({ forcedColors });
      const marks = await packages(page)
        .getByRole('tab')
        .evaluateAll((tabs) =>
          tabs.map((tab) => [
            [...tab.querySelectorAll('path')].every((path) => path.getTotalLength() > 20),
            tab.querySelectorAll('path').length > 0,
            getComputedStyle(tab, '::after').borderBottomWidth === '2px',
          ]),
        );
      expect(marks).toEqual([0, 1, 2, 3, 4].map((index) => [true, true, index === 0]));
    }
  });

  test('are all there without JavaScript', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/');
    for (const [, command] of PACKAGES) {
      await expect(packages(page).getByText(command, { exact: true })).toBeVisible();
    }
    await expect(packages(page).getByRole('tab')).toHaveCount(0);
    await context.close();
  });
});

test('every icon the pages refer to exists', async ({ page, request }) => {
  await page.goto('/ru/');
  const icons = await page
    .locator('link[rel="icon"], link[rel="apple-touch-icon"]')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href')!));
  expect(icons).toEqual(['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png']);
  for (const icon of icons) {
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

test('diagrams are drawn', async ({ page }) => {
  await page.goto('/docs/architecture');
  const diagrams = page.locator('.diagram svg');
  await expect(diagrams.first()).toContainText('IndexedDB', { timeout: 15_000 });
  await expect(diagrams.last()).toContainText('@synclith/react');
});

test('search finds pages in the current language', async ({ page }) => {
  await page.goto('/ru/docs/client');
  await page.getByRole('button', { name: 'Поиск' }).first().click();
  await page.getByRole('searchbox').fill('вкладки');
  await expect(page.locator('.VPLocalSearchBox .result').first()).toBeVisible();
});

const PAGES = [
  '',
  'docs/getting-started',
  'docs/client',
  'docs/server-node',
  'docs/architecture',
  'docs/benchmarks',
];
for (const language of ['en', 'ru', 'kk'] as const) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`pages in ${language}, ${colorScheme}: no errors, no violations, no overflow`, async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({
        colorScheme,
        locale: 'en-US',
        reducedMotion: 'reduce',
        baseURL: baseURL!,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
      for (const path of PAGES) {
        await page.goto(`/${language === 'en' ? '' : `${language}/`}${path}`);
        await expect(heading(page)).toBeVisible();
        if (path.endsWith('architecture'))
          await expect(page.locator('.diagram svg')).toHaveCount(2);
        const { violations } = await new AxeBuilder({ page }).exclude('.diagram').analyze();
        expect(violations.map(({ id, nodes }) => [path, id, nodes[0]?.html])).toEqual([]);
        for (const width of [360, 768, 1440]) {
          await page.setViewportSize({ width, height: 800 });
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, `${path} at ${width}px`).toBe(0);
        }
      }
      expect(errors).toEqual([]);
      await context.close();
    });
  }
}
