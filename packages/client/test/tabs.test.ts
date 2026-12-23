import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvents } from '../src/channel.js';
import type { SynclithOptions, SynclithClient } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import { FakeServer, until, wait } from './fake-server.js';

type Data = { countries: string[]; rates: number };

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
  vi.unstubAllGlobals();
});

let namespace = 0;

/** Clients sharing IndexedDB, Web Locks and BroadcastChannel, like tabs of one browser. */
function openTabs(count: number, options: Partial<SynclithOptions<Data>> = {}) {
  const server = new FakeServer({ countries: ['KZ'], rates: 12 });
  const name = `tabs-${namespace++}`;
  const open = () => {
    const client = createSynclith<Data>({
      datasets: { countries: {}, rates: {} },
      namespace: name,
      transport: server.transport,
      channel: server.channel,
      notificationDelayMs: 5,
      ...options,
    });
    clients.push(client);
    return client;
  };
  return { server, open, tabs: Array.from({ length: count }, open) };
}

const settled = (tabs: SynclithClient<Data>[]) =>
  until(() => tabs.every((tab) => tab.status.confirmed && !tab.status.syncing), 'all tabs');

describe('several tabs', () => {
  it('started together download the data once', async () => {
    const { server, tabs } = openTabs(4);
    await Promise.all(tabs.map((tab) => tab.activate('alice')));
    await Promise.all(tabs.map((tab) => tab.ready()));
    await settled(tabs);
    const downloads = server.requests.filter(({ known }) => Object.values(known).includes(null));
    expect(downloads).toHaveLength(1);
    expect(tabs.map((tab) => tab.get('rates').data)).toEqual([12, 12, 12, 12]);
    expect(tabs.reduce((sum, tab) => sum + tab.metrics().adoptedFromTabs, 0)).toBe(6);
  });

  it('confirm what they take over from a tab that asked before they were connected', async () => {
    // Both tabs lose the connection, and a change is committed meanwhile. The first one back
    // downloads it. The second finds it in storage, confirmed before its own connection was
    // listening. That confirmation does not count for it, so it has to ask once itself.
    const server = new FakeServer({ countries: ['KZ'], rates: 12 });
    server.notify = false;
    const name = `tabs-${namespace++}`;
    const open = () => {
      let events!: ChannelEvents;
      const client = createSynclith<Data>({
        datasets: { countries: {}, rates: { policy: 'verify-first' } },
        namespace: name,
        transport: server.transport,
        channel: (target) => {
          events = target;
          target.connecting();
          return { wake() {}, close() {} };
        },
        fallbackIntervalMs: 0,
      });
      clients.push(client);
      const connect = () => {
        events.connecting();
        events.message({ type: 'ready', versions: server.versions() });
      };
      return { client, connect, drop: () => events.down(500) };
    };
    const [first, second] = [open(), open()];
    const tabs = [first.client, second.client];
    await Promise.all(tabs.map((tab) => tab.activate('alice')));
    first.connect();
    second.connect();
    await settled(tabs);

    first.drop();
    second.drop();
    server.set('rates', 16);
    const release = server.hold();
    const before = server.requests.length;
    first.connect();
    await until(() => server.requests.length > before, 'the request of the first tab');
    await wait(5);
    second.connect();
    await wait(20);
    release();
    await until(() => first.client.get('rates').data === 16, 'the first tab');
    await settled(tabs);
    expect(second.client.get('rates')).toMatchObject({
      status: 'ready',
      data: 16,
      freshness: 'confirmed',
    });
  });

  it('answer one notification with one request', async () => {
    const { server, tabs } = openTabs(4);
    await Promise.all(tabs.map((tab) => tab.activate('alice')));
    await settled(tabs);
    server.requests.length = 0;
    server.set('rates', 16);
    await until(() => tabs.every((tab) => tab.get('rates').data === 16));
    await settled(tabs);
    expect(server.requests).toHaveLength(1);
  });

  it('update a tab that never received the notification', async () => {
    const { server, open } = openTabs(0);
    const [informed, deaf] = [open(), createDeaf()];
    function createDeaf() {
      const client = createSynclith<Data>({
        datasets: { countries: {}, rates: {} },
        namespace: `tabs-${namespace - 1}`,
        transport: server.transport,
        channel: false,
      });
      clients.push(client);
      return client;
    }
    await Promise.all([informed.activate('alice'), deaf.activate('alice')]);
    await until(() => informed.status.confirmed && deaf.get('rates').data === 12);
    server.set('rates', 16);
    await until(() => deaf.get('rates').data === 16);
    expect(deaf.get('rates').source).toBe('tab');
  });

  it.each([
    ['BroadcastChannel', () => vi.stubGlobal('BroadcastChannel', undefined)],
    ['Web Locks', () => vi.stubGlobal('navigator', {})],
  ])('stay correct without %s', async (_name, remove) => {
    remove();
    const { server, tabs } = openTabs(3);
    await Promise.all(tabs.map((tab) => tab.activate('alice')));
    await settled(tabs);
    server.set('rates', 16);
    server.set('rates', 17);
    await until(() => tabs.every((tab) => tab.get('rates').data === 17));
    await settled(tabs);
    const late = openLate(server);
    await late.activate('alice');
    expect(late.get('rates').data).toBe(17);
  });

  function openLate(server: FakeServer) {
    const client = createSynclith<Data>({
      datasets: { countries: {}, rates: {} },
      namespace: `tabs-${namespace - 1}`,
      transport: server.transport,
      channel: false,
    });
    clients.push(client);
    return client;
  }

  it('are not held up by a tab that is stuck', async () => {
    const { server, tabs } = openTabs(2, { tabLockTimeoutMs: 30 });
    const [stuck, healthy] = tabs as [SynclithClient<Data>, SynclithClient<Data>];
    server.hold();
    await stuck.activate('alice');
    await until(() => server.requests.length === 1);
    Object.assign(server, { transport: undefined });
    void healthy.activate('alice');
    await until(() => server.requests.length === 2, 'the second tab to go ahead');
  });

  it('sign out together', async () => {
    const { tabs } = openTabs(3);
    await Promise.all(tabs.map((tab) => tab.activate('alice')));
    await settled(tabs);
    const origins: string[] = [];
    tabs[1]!.onEvent((event) => event.type === 'deactivated' && origins.push(event.origin));
    await tabs[0]!.deactivate({ purge: true });
    await until(() => tabs.every((tab) => tab.status.context === null));
    expect(origins).toEqual(['tab']);
    expect(tabs[2]!.get('rates').data).toBeUndefined();
  });

  it('of different users ignore each other', async () => {
    const { tabs } = openTabs(2);
    const [alice, bob] = tabs as [SynclithClient<Data>, SynclithClient<Data>];
    await Promise.all([alice.activate('alice'), bob.activate('bob')]);
    await settled(tabs);
    await alice.deactivate();
    await wait(20);
    expect(bob.get('rates').data).toBe(12);
  });

  it('survive one of them closing in the middle of a request', async () => {
    const { server, tabs } = openTabs(2);
    const [closing, remaining] = tabs as [SynclithClient<Data>, SynclithClient<Data>];
    const release = server.hold();
    await closing.activate('alice');
    await until(() => server.requests.length === 1);
    void remaining.activate('alice');
    await wait(10);
    closing.destroy();
    release();
    await until(() => remaining.get('rates').data === 12);
  });
});
