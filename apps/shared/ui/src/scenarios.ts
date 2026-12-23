import { ref, shallowReactive } from 'vue';
import type { Router } from 'vue-router';
import { api } from './api.js';
import type { AppState } from './app-state.js';
import { formatBytes, formatMs, plural } from './format.js';
import { pause, recorder } from './recorder.js';
import type { DatasetName, ReferenceGateway, Role } from './types.js';
import { DATASET_TITLES, ROLE_TITLES } from './types.js';

export interface Outcome {
  readonly at: number;
  readonly lines: readonly string[];
}

export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  /** Explains why a scenario does not exist in this application. */
  readonly unavailable?: (gateway: ReferenceGateway) => string | null;
  run(context: ScenarioContext): Promise<readonly string[] | void>;
}

export interface ScenarioContext {
  readonly app: AppState;
  readonly gateway: ReferenceGateway;
  readonly router: Router;
}

const PENDING_KEY = 'halden:pending-scenario';
const OUTCOMES_KEY = 'halden:outcomes';

// Module state, because some scenarios leave the Performance Lab and come back.
export const outcomes = shallowReactive(new Map<string, Outcome>(readOutcomes()));
export const running = ref<string | null>(null);

export function saveOutcome(id: string, lines: readonly string[]): void {
  outcomes.set(id, { at: Date.now(), lines });
  sessionStorage.setItem(OUTCOMES_KEY, JSON.stringify([...outcomes]));
}

function readOutcomes(): [string, Outcome][] {
  try {
    return JSON.parse(sessionStorage.getItem(OUTCOMES_KEY) ?? '[]') as [string, Outcome][];
  } catch {
    return [];
  }
}

/** Continues a scenario that had to reload the page. */
export async function finishPendingScenario(): Promise<string | null> {
  const id = sessionStorage.getItem(PENDING_KEY);
  if (!id) return null;
  const known = recorder.runs[0]?.id;
  // The run of this page load is recorded shortly after the data has been verified.
  for (let i = 0; i < 100 && isBeforeThisPage(recorder.runs[0]?.startedAt); i += 1) await pause(50);
  sessionStorage.removeItem(PENDING_KEY);
  if (recorder.runs[0]?.id === known && isBeforeThisPage(recorder.runs[0]?.startedAt)) return null;
  saveOutcome(id, describeRun());
  return id;
}

const isBeforeThisPage = (startedAt: number | undefined) =>
  startedAt === undefined || startedAt < performance.timeOrigin - 1;

function reload(id: string): Promise<void> {
  sessionStorage.setItem(PENDING_KEY, id);
  location.reload();
  return new Promise(() => undefined);
}

function describeRun(): string[] {
  const run = recorder.runs[0];
  if (!run) return ['Nothing was measured.'];
  return [
    `Interface ready after ${formatMs(run.readyMs)}, data verified after ${formatMs(run.verifiedMs)}.`,
    `${plural(run.requests, 'reference request')}, ${formatBytes(run.bytes)} transferred.`,
    `${plural(run.fromCache, 'dataset')} from the cache, ${run.downloaded} downloaded.`,
  ];
}

const traffic = (since: number) => {
  const { requests, bytes } = recorder.traffic(since);
  return `${plural(requests, 'reference request')}, ${formatBytes(bytes)} transferred.`;
};

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) return false;
    await pause(5);
  }
  return true;
}

const fingerprint = (gateway: ReferenceGateway, name: DatasetName) =>
  JSON.stringify(gateway.data(name).value);

/** Changes datasets on the server and watches whether the interface notices by itself. */
export async function changeOnServer(
  gateway: ReferenceGateway,
  datasets: DatasetName[],
): Promise<string[]> {
  const visible = datasets.filter((name) =>
    gateway.datasets.value.some((row) => row.name === name && row.state === 'ready'),
  );
  const before = new Map(visible.map((name) => [name, fingerprint(gateway, name)]));
  const started = performance.now();
  await api('/lab/changes', { method: 'POST', body: { datasets } });
  const committed = performance.now();
  recorder.note(
    'step',
    `Changed on the server: ${datasets.map((n) => DATASET_TITLES[n]).join(', ')}`,
  );
  // Nothing to watch would count as "everything updated" at once.
  if (visible.length === 0) return ['Changed on the server. You have no access to this data.'];
  const updated = await until(
    () => visible.every((name) => fingerprint(gateway, name) !== before.get(name)),
    gateway.mode === 'baseline' ? 1500 : 5000,
  );
  const elapsed = performance.now() - committed;
  await pause(200);
  if (updated) {
    return [
      `${plural(visible.length, 'dataset')} updated ${formatMs(elapsed)} after the change was committed.`,
      traffic(started),
    ];
  }
  return [
    'The interface still shows the old values.',
    gateway.mode === 'baseline'
      ? 'Nothing tells this application about changes. It will see them on the next full load.'
      : traffic(started),
  ];
}

const needsChannel = (gateway: ReferenceGateway) =>
  gateway.channel ? null : 'This application has no notification channel.';

const needsCache = (gateway: ReferenceGateway) =>
  gateway.mode === 'optimized' ? null : 'This application keeps no local copies.';

export const SCENARIO_GROUPS: readonly { title: string; scenarios: readonly Scenario[] }[] = [
  {
    title: 'Loading',
    scenarios: [
      {
        id: 'first-visit',
        title: 'First visit',
        description: 'Deletes local copies, then loads the application from scratch.',
        action: 'Reload empty',
        async run() {
          await clearStoredData();
          await reload('first-visit');
        },
      },
      {
        id: 'reload',
        title: 'Page reload',
        description: 'What a user gets when opening the application again.',
        action: 'Reload',
        run: () => reload('reload'),
      },
      {
        id: 'sign-in-again',
        title: 'Sign out and in again',
        description: 'The same user returns. Everything visible is cleared in between.',
        action: 'Sign in again',
        async run({ app }) {
          const id = app.session.value!.user.id;
          const previous = recorder.runs[0]?.id;
          await app.signOut();
          await app.signIn(id);
          await until(() => recorder.runs[0]?.id !== previous, 10_000);
          return describeRun();
        },
      },
      {
        id: 'navigation',
        title: 'Move between sections',
        description: 'Opens every section once and returns here.',
        action: 'Tour',
        async run({ router }) {
          const started = performance.now();
          for (const path of ['/invoices', '/invoices/new', '/reference', '/lab']) {
            await router.push(path);
            await pause(250);
          }
          return [`Four sections opened. ${traffic(started)}`];
        },
      },
      {
        id: 'clear-cache',
        title: 'Clear the local cache',
        description: 'Deletes local copies while the application is running.',
        action: 'Clear',
        unavailable: needsCache,
        async run({ gateway }) {
          const started = performance.now();
          await gateway.clearCache();
          const elapsed = performance.now() - started;
          await pause(200);
          return [`Complete again after ${formatMs(elapsed)}.`, traffic(started)];
        },
      },
      {
        id: 'force-refresh',
        title: 'Force a refresh',
        description: 'Downloads all reference data, current or not.',
        action: 'Refresh',
        async run({ gateway }) {
          const started = performance.now();
          await gateway.refresh();
          const elapsed = performance.now() - started;
          await pause(200);
          return [`Finished after ${formatMs(elapsed)}.`, traffic(started)];
        },
      },
    ],
  },
  {
    title: 'Changes on the server',
    scenarios: [
      {
        id: 'change-one',
        title: 'One dataset changes',
        description: 'Another user renames a payment method.',
        action: 'Change',
        run: ({ gateway }) => changeOnServer(gateway, ['payment-methods']),
      },
      {
        id: 'change-several',
        title: 'Five datasets change at once',
        description: 'One transaction touches five tables.',
        action: 'Change',
        run: ({ gateway }) =>
          changeOnServer(gateway, [
            'payment-methods',
            'payment-terms',
            'document-types',
            'transaction-statuses',
            'customer-categories',
          ]),
      },
      {
        id: 'repeat-notifications',
        title: 'Repeated notifications',
        description: 'The server sends five copies of a notification for unchanged versions.',
        action: 'Send',
        unavailable: needsChannel,
        async run({ gateway }) {
          const started = performance.now();
          const before = gateway.counters();
          await api('/lab/repeat-notifications', { method: 'POST' });
          await pause(400);
          const after = gateway.counters();
          return [
            `${after.notifications! - before.notifications!} notifications received, ` +
              `${after.redundantNotifications! - before.redundantNotifications!} recognized as repeated.`,
            traffic(started),
          ];
        },
      },
    ],
  },
  {
    title: 'Interrupted connection',
    scenarios: [
      {
        id: 'missed-change',
        title: 'Change while disconnected',
        description: 'Cuts the notification channel, changes tax rates, then reconnects.',
        action: 'Run',
        unavailable: needsChannel,
        async run({ gateway }) {
          const channel = gateway.channel!;
          channel.block();
          await pause(150);
          const before = fingerprint(gateway, 'tax-rates');
          await api('/lab/changes', { method: 'POST', body: { datasets: ['tax-rates'] } });
          recorder.note('step', 'Changed on the server: Tax rates', 'The client is disconnected');
          await pause(600);
          const missed = fingerprint(gateway, 'tax-rates') === before;
          const restored = performance.now();
          channel.restore();
          const updated = await until(() => fingerprint(gateway, 'tax-rates') !== before, 8000);
          const elapsed = performance.now() - restored;
          await pause(200);
          return [
            missed
              ? 'While disconnected, the interface kept the old rate.'
              : 'A freshness check found the change before the connection was back.',
            updated
              ? `Detected by comparing versions, ${formatMs(elapsed)} after reconnecting.`
              : 'The change has not been detected yet.',
            traffic(restored),
          ];
        },
      },
      {
        id: 'toggle-channel',
        title: 'Connection loss',
        description: 'Cuts or restores the notification channel. The state is shown at the top.',
        action: 'Cut or restore',
        unavailable: needsChannel,
        async run({ gateway }) {
          const channel = gateway.channel!;
          if (channel.blocked.value) {
            const started = performance.now();
            channel.restore();
            await until(() => gateway.counters().connection === 'connected', 8000);
            await pause(200);
            return [
              `Connected again after ${formatMs(performance.now() - started - 200)}.`,
              traffic(started),
            ];
          }
          channel.block();
          return ['Disconnected. Versions are now checked every 30 seconds instead.'];
        },
      },
    ],
  },
  {
    title: 'Tabs, users and permissions',
    scenarios: [
      {
        id: 'tabs',
        title: 'Several tabs',
        description: 'Opens two more tabs, then changes one dataset. Tabs report their requests.',
        action: 'Open tabs',
        async run({ gateway }) {
          const opened = [open('/invoices', '_blank'), open('/invoices', '_blank')];
          if (opened.some((tab) => tab === null)) {
            return ['The browser blocked the new tabs. Allow pop-ups for this site and try again.'];
          }
          await pause(2500);
          const before = await askTabs();
          const own = recorder.traffic(0).requests;
          await changeOnServer(gateway, ['payment-terms']);
          await pause(800);
          const after = await askTabs();
          let requests = recorder.traffic(0).requests - own;
          let updated = 0;
          for (const [tab, report] of after) {
            const earlier = before.get(tab);
            requests += report.requests - (earlier?.requests ?? 0);
            if (earlier && earlier.terms !== report.terms) updated += 1;
          }
          return [
            `${after.size + 1} tabs are open. Together they sent ${plural(requests, 'reference request')} for one change.`,
            `${updated} of ${plural(after.size, 'other tab')} updated without a reload.`,
          ];
        },
      },
      {
        id: 'switch-user',
        title: 'Switch to another user',
        description: 'Signs in as a different person in the same browser.',
        action: 'Switch',
        async run({ app }) {
          const next = app.session.value!.user.id === 'ines' ? 'tomas' : 'ines';
          const previous = recorder.runs[0]?.id;
          await app.signOut();
          await app.signIn(next);
          await until(() => recorder.runs[0]?.id !== previous, 10_000);
          return [`Signed in as ${app.session.value?.user.name}.`, ...describeRun()];
        },
      },
      {
        id: 'change-role',
        title: 'Permissions change',
        description: 'An administrator changes your role. Auditors may not see cost centers.',
        action: 'Change role',
        async run({ app, gateway }) {
          const role: Role = app.session.value!.user.role === 'auditor' ? 'manager' : 'auditor';
          const expected = role === 'auditor' ? 'unavailable' : 'ready';
          const started = performance.now();
          await api('/lab/role', { method: 'PUT', body: { role } });
          await app.refreshSession();
          const applied = await until(
            () =>
              gateway.datasets.value.find(({ name }) => name === 'cost-centers')?.state ===
              expected,
            gateway.mode === 'baseline' ? 1500 : 5000,
          );
          const elapsed = performance.now() - started;
          await pause(200);
          return [
            `You are now ${ROLE_TITLES[role].toLowerCase()}.`,
            applied
              ? `Cost centers became ${expected === 'ready' ? 'available' : 'unavailable'} after ${formatMs(elapsed)}.`
              : 'Cost centers did not change here. That takes a full load.',
            traffic(started),
          ];
        },
      },
    ],
  },
  {
    title: 'Critical operation',
    scenarios: [
      {
        id: 'stale-operation',
        title: 'Create an invoice with an outdated tax rate',
        description:
          'Prepares an invoice, then changes the standard rate behind its back. Press "Create invoice" to see the server refuse it.',
        action: 'Prepare',
        async run({ gateway, router }) {
          // Without this, the form would be updated before anybody could press the button.
          gateway.channel?.block();
          await router.push({ path: '/invoices/new', query: { scenario: 'stale' } });
          await pause(150);
          await api('/lab/changes', { method: 'POST', body: { datasets: ['tax-rates'] } });
          recorder.note('step', 'Changed on the server: Tax rates', 'The form does not know');
          return ['The invoice form was prepared with a rate that has changed since.'];
        },
      },
    ],
  },
];

async function clearStoredData(): Promise<void> {
  const databases = (await indexedDB.databases?.()) ?? [];
  await Promise.all(
    databases.map(
      ({ name }) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name!);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        }),
    ),
  );
}

// -- Counting requests of other tabs ------------------------------------------------------------

interface TabReport {
  readonly tab: string;
  readonly requests: number;
  readonly terms: string;
}

// Neither exists everywhere, and a module that fails to load leaves the page blank:
// randomUUID() is missing wherever the page is not served over HTTPS or from localhost.
const lab = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('halden-lab');
const tabId =
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Answers when the Performance Lab in another tab asks what this tab has requested. */
export function reportToOtherTabs(gateway: ReferenceGateway): void {
  lab?.addEventListener('message', ({ data }) => {
    if (data !== 'report') return;
    const report: TabReport = {
      tab: tabId,
      requests: recorder.traffic(0).requests,
      terms: fingerprint(gateway, 'payment-terms'),
    };
    lab.postMessage(report);
  });
}

async function askTabs(): Promise<Map<string, TabReport>> {
  const reports = new Map<string, TabReport>();
  const collect = ({ data }: MessageEvent<unknown>) => {
    if (typeof data === 'object' && data !== null) {
      const report = data as TabReport;
      reports.set(report.tab, report);
    }
  };
  if (!lab) return reports;
  lab.addEventListener('message', collect);
  lab.postMessage('report');
  await pause(400);
  lab.removeEventListener('message', collect);
  return reports;
}
