import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SynclithOptions, SynclithClient } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import { externalChannel } from '../src/channel.js';
import { SynclithError } from '../src/errors.js';
import type { SynclithEvent } from '../src/events.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { FakeServer, until, wait } from './fake-server.js';

interface Data {
  countries: string[];
  rates: number;
  limits: string;
}

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
  vi.restoreAllMocks();
});

let namespace = 0;

function setup(
  options: Partial<SynclithOptions<Data>> & { server?: FakeServer; isolated?: boolean } = {},
) {
  const { server = new FakeServer({ countries: ['KZ'], rates: 12, limits: 'low' }), ...rest } =
    options;
  const client = createSynclith<Data>({
    datasets: { countries: {}, rates: {}, limits: {} },
    namespace: `test-${namespace++}`,
    transport: server.transport,
    channel: server.channel,
    storage: 'memory',
    tabs: false,
    notificationDelayMs: 5,
    ...rest,
  });
  clients.push(client);
  const events: SynclithEvent[] = [];
  client.onEvent((event) => events.push(event));
  return { client, server, events };
}

const of = <T extends SynclithEvent['type']>(events: SynclithEvent[], type: T) =>
  events.filter((event): event is Extract<SynclithEvent, { type: T }> => event.type === type);

describe('loading', () => {
  it('loads everything missing with a single request', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await client.ready();
    expect(client.get('countries').data).toEqual(['KZ']);
    expect(client.get('rates')).toMatchObject({ status: 'ready', source: 'network', data: 12 });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.known).toEqual({ countries: null, rates: null, limits: null });
  });

  it('serves cached data before the server has answered and then confirms it', async () => {
    const storage = new MemoryStorage();
    const { client: first, server } = setup({ storage });
    await first.activate('alice');
    await first.ready();
    await until(() => first.status.confirmed && !first.status.syncing);
    first.destroy();

    server.requests.length = 0;
    const release = server.hold();
    const { client: second, events } = setup({ storage, server, channel: false });
    await second.activate('alice');
    expect(second.get('countries')).toMatchObject({
      status: 'ready',
      data: ['KZ'],
      source: 'cache',
      freshness: 'unconfirmed',
    });
    await second.ready();
    expect(of(events, 'ready')[0]).toMatchObject({ fromCache: true });
    release();
    await until(() => second.status.confirmed);
    expect(server.requests).toHaveLength(1);
    expect(second.get('countries').freshness).toBe('confirmed');
    expect(second.metrics()).toMatchObject({ cacheHits: 3, cacheMisses: 0, initialLoads: 0 });
  });

  it('downloads only what changed while the application was closed', async () => {
    const storage = new MemoryStorage();
    const { client: first, server } = setup({ storage });
    await first.activate('alice');
    await first.ready();
    await until(() => !first.status.syncing);
    first.destroy();
    server.set('rates', 20);

    const answers = vi.spyOn(server, 'answer');
    const { client: second } = setup({ storage, server, channel: false });
    await second.activate('alice');
    await until(() => second.status.confirmed);
    expect(second.get('rates').data).toBe(20);
    expect(answers.mock.results[0]!.value).toMatchObject({
      current: ['countries', 'limits'],
      changed: { rates: { data: 20 } },
    });
    expect(second.metrics()).toMatchObject({ updates: 1, missedUpdates: 1 });
  });

  it('shares one request between concurrent readers', async () => {
    const { client, server } = setup({ channel: false });
    void client.activate('alice');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => [client.load('rates'), client.load('countries')]).flat(),
    );
    expect(results.slice(0, 2)).toEqual([12, ['KZ']]);
    expect(server.requests).toHaveLength(1);
  });

  it('does not touch lazy datasets until somebody needs them', async () => {
    const { client, server } = setup({
      datasets: { countries: {}, rates: { preload: false }, limits: { preload: false } },
    });
    await client.activate('alice');
    await client.ready();
    expect(Object.keys(server.requests[0]!.known)).toEqual(['countries']);
    expect(client.get('rates').status).toBe('idle');
    expect(await client.load('rates')).toBe(12);
    const seen: unknown[] = [];
    client.subscribe('limits', (state) => seen.push(state.data));
    await until(() => seen.includes('low'));
  });

  it('recovers from failures with retries and reports them meanwhile', async () => {
    const { client, server } = setup({ channel: false });
    server.error = new SynclithError('network', 'offline');
    await client.activate('alice');
    await expect(client.ready()).rejects.toMatchObject({ code: 'network' });
    expect(client.get('rates')).toMatchObject({ status: 'error', data: undefined });
    server.error = null;
    await until(() => client.get('rates').status === 'ready');
    expect(client.get('rates').error).toBeNull();
  });

  it('keeps showing data when a refresh fails', async () => {
    const { client, server } = setup({ channel: false });
    await client.activate('alice');
    await client.ready();
    server.error = new SynclithError('network', 'offline');
    await expect(client.check()).rejects.toMatchObject({ code: 'network' });
    expect(client.get('rates')).toMatchObject({ status: 'ready', data: 12 });
    expect(client.get('rates').error?.code).toBe('network');
  });

  it('isolates a dataset the server cannot load', async () => {
    const { client, server } = setup({ channel: false });
    server.failing.add('limits');
    await client.activate('alice');
    await expect(client.load('limits')).rejects.toMatchObject({ code: 'load_failed' });
    expect(await client.load('rates')).toBe(12);
    server.failing.clear();
    await until(() => client.get('limits').status === 'ready');
  });

  it('requires an active context and known names', async () => {
    const { client } = setup();
    await expect(client.load('rates')).rejects.toMatchObject({ code: 'deactivated' });
    expect(() => client.get('typo' as 'rates')).toThrow('Unknown dataset');
    expect(() => client.activate('')).toThrow('non-empty');
  });
});

describe('notifications', () => {
  async function online(options: Parameters<typeof setup>[0] = {}) {
    const context = setup(options);
    await context.client.activate('alice');
    await until(
      () => context.client.status.confirmed && context.client.status.connection === 'connected',
    );
    await until(() => !context.client.status.syncing);
    context.server.requests.length = 0;
    return context;
  }

  it('fetches exactly the dataset that changed', async () => {
    const { client, server, events } = await online();
    server.set('rates', 16);
    expect(client.get('rates').freshness).toBe('stale');
    await until(() => client.get('rates').data === 16);
    expect(server.requests).toHaveLength(1);
    expect(Object.keys(server.requests[0]!.known)).toEqual(['rates']);
    expect(client.get('rates').freshness).toBe('confirmed');
    const update = of(events, 'updated').at(-1)!;
    expect(update).toMatchObject({ dataset: 'rates', missed: false });
    expect(update.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('ignores duplicates and late notifications', async () => {
    const { client, server } = await online();
    const old = server.version('rates');
    const version = server.set('rates', 16);
    for (let i = 0; i < 5; i += 1) server.send({ type: 'changed', versions: { rates: version } });
    await until(() => client.get('rates').data === 16);
    server.send({ type: 'changed', versions: { rates: old } });
    server.send({ type: 'changed', versions: { rates: version } });
    await wait(30);
    expect(server.requests).toHaveLength(1);
    expect(client.metrics().redundantNotifications).toBe(7);
  });

  it('combines several changes into one request', async () => {
    const { client, server } = await online();
    server.set('rates', 16);
    server.set('countries', ['DE']);
    server.set('limits', 'high');
    await until(() => client.status.confirmed);
    expect(server.requests).toHaveLength(1);
    expect(client.get('limits').data).toBe('high');
  });

  it('does not lose a change announced while a request is running', async () => {
    const { client, server } = await online();
    const release = server.hold();
    server.set('rates', 16);
    await until(() => server.requests.length === 1);
    server.set('rates', 18); // The answer on its way still contains 16.
    release();
    await until(() => client.get('rates').data === 18);
    expect(server.requests).toHaveLength(2);
    expect(client.get('rates').freshness).toBe('confirmed');
  });

  it('asks again when a lagging server answers with less than it announced', async () => {
    const { client, server } = await online();
    const [epoch, schema, scope] = server.version('rates').split('.');
    server.send({ type: 'changed', versions: { rates: `${epoch}.${schema}.${scope}.2` } });
    await until(() => server.requests.length >= 2);
    expect(client.get('rates')).toMatchObject({ data: 12, freshness: 'stale' });
    server.notify = false;
    server.set('rates', 16);
    await until(() => client.get('rates').data === 16);
  });

  it('works through an existing WebSocket of the application', async () => {
    const socket = externalChannel();
    const { client, server } = setup({ channel: socket.channel });
    await client.activate('alice');
    await client.ready();
    socket.push({ type: 'ready', versions: server.versions() });
    expect(client.status.connection).toBe('connected');
    server.set('rates', 16);
    socket.push(JSON.stringify({ type: 'changed', versions: { rates: server.version('rates') } }));
    await until(() => client.get('rates').data === 16);
    socket.push('garbage');
    socket.push({ type: 'changed', versions: { rates: 5 } });
    socket.down();
    expect(client.status.connection).toBe('waiting');
  });
});

describe('recovery', () => {
  it('finds changes that happened while disconnected without downloading the rest', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    server.requests.length = 0;
    server.acceptConnections = false;
    server.dropConnections();
    expect(client.status.connection).toBe('waiting');
    server.set('rates', 16);
    server.acceptConnections = true;
    await until(() => client.get('rates').data === 16);
    expect(server.requests).toHaveLength(1);
    expect(Object.keys(server.requests[0]!.known)).toEqual(['rates']);
    expect(client.metrics()).toMatchObject({ missedUpdates: 1, reconnects: 1 });
  });

  it('sends no request at all when nothing changed during the interruption', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    server.requests.length = 0;
    server.dropConnections();
    await until(() => client.status.connection === 'connected');
    await wait(20);
    expect(server.requests).toHaveLength(0);
    expect(client.status.confirmed).toBe(true);
  });

  it('detects changes by polling when notifications never arrive', async () => {
    const { client, server } = setup({ channel: false, fallbackIntervalMs: 20 });
    await client.activate('alice');
    await client.ready();
    server.set('rates', 16);
    await until(() => client.get('rates').data === 16);
    expect(client.metrics().missedUpdates).toBe(1);
  });

  it('downloads everything once after the version store was replaced', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await until(() => client.status.confirmed && !client.status.syncing);
    server.epoch = 'e2';
    server.rows.get('rates')!.data = 99;
    server.dropConnections();
    await until(() => client.get('rates').data === 99);
    expect(client.get('rates').version).toBe('e2.1.0.1');
  });

  it('keeps its data when the server is behind and does not call it confirmed', async () => {
    const { client, server } = setup({ channel: false });
    await client.activate('alice');
    server.set('rates', 16);
    await client.ready();
    await client.check();
    server.rows.get('rates')!.revision = 1;
    await expect(client.check(['rates'])).rejects.toMatchObject({ code: 'server_behind' });
    expect(client.get('rates')).toMatchObject({ data: 16, freshness: 'unconfirmed' });
  });

  it('removes datasets that were withdrawn and brings them back', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await until(() => client.status.confirmed && !client.status.syncing);
    const row = server.rows.get('limits')!;
    server.rows.delete('limits');
    server.send({ type: 'manifest', versions: server.versions() });
    await until(() => client.get('limits').status === 'unavailable');
    expect(client.get('limits').data).toBeUndefined();
    await expect(client.load('limits')).rejects.toMatchObject({ code: 'unavailable' });
    await client.ready();
    server.rows.set('limits', row);
    server.send({ type: 'manifest', versions: server.versions() });
    await until(() => client.get('limits').status === 'ready');
  });

  it('replaces data after a permission change', async () => {
    const { client, server } = setup();
    await client.activate('alice');
    await until(() => client.status.confirmed && !client.status.syncing);
    Object.assign(server.rows.get('limits')!, { scope: 'ff', data: 'unlimited' });
    server.send({ type: 'manifest', versions: server.versions() });
    await until(() => client.get('limits').data === 'unlimited');
  });
});

describe('verify-first', () => {
  const datasets = { countries: {}, rates: { policy: 'verify-first' as const }, limits: {} };

  it('withholds the cached copy until the server has confirmed it', async () => {
    const storage = new MemoryStorage();
    const { client: first, server } = setup({ storage, datasets });
    await first.activate('alice');
    await first.ready();
    await until(() => !first.status.syncing);
    first.destroy();

    const release = server.hold();
    const { client } = setup({ storage, server, datasets, channel: false });
    await client.activate('alice');
    expect(client.get('countries').status).toBe('ready');
    expect(client.get('rates')).toMatchObject({
      status: 'loading',
      data: undefined,
      freshness: 'unconfirmed',
    });
    expect(client.versions(['countries', 'rates'])).toMatchObject({ rates: null });
    const loading = client.load('rates');
    release();
    expect(await loading).toBe(12);
  });

  it('withdraws data as soon as it is known to be outdated', async () => {
    const { client, server } = setup({ datasets });
    await client.activate('alice');
    await until(() => client.status.confirmed && !client.status.syncing);
    const release = server.hold();
    server.set('rates', 16);
    expect(client.get('rates')).toMatchObject({ status: 'loading', data: undefined });
    release();
    await until(() => client.get('rates').data === 16);
  });

  it('withdraws data when confirmation lapses without a connection', async () => {
    const { client, server } = setup({
      datasets,
      channel: false,
      confirmationTtlMs: 60,
      fallbackIntervalMs: 0,
    });
    await client.activate('alice');
    await client.ready();
    expect(client.get('rates').data).toBe(12);
    await until(() => client.get('rates').status === 'loading');
    expect(client.get('countries').data).toEqual(['KZ']);
    server.error = new SynclithError('network', 'offline');
    await expect(client.load('rates')).rejects.toMatchObject({ code: 'network' });
  });
});

describe('contexts', () => {
  it('clears everything synchronously when the user changes', async () => {
    const { client } = setup();
    await client.activate('alice');
    await client.ready();
    const seen: unknown[] = [];
    client.subscribe('limits', (state) => seen.push(state.data));
    void client.activate('bob');
    expect(client.get('limits').data).toBeUndefined();
    expect(client.get('countries').data).toBeUndefined();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((data) => data === undefined)).toBe(true);
  });

  it('never shows an answer that was requested for the previous user', async () => {
    const storage = new MemoryStorage();
    const { client, server, events } = setup({ storage, channel: false });
    const release = server.hold();
    await client.activate('alice');
    await until(() => server.requests.length === 1);
    server.rows.get('limits')!.data = "bob's limit";
    void client.activate('bob');
    release();
    await client.ready();
    expect(client.get('limits').data).toBe("bob's limit");
    expect(await storage.load('alice')).toEqual([]);
    expect(of(events, 'updated')).toHaveLength(3);
  });

  it('discards late answers even if the transport ignores the abort signal', async () => {
    const server = new FakeServer({ countries: ['KZ'], rates: 1, limits: 'x' });
    const release = server.hold();
    const { client, events } = setup({
      server,
      channel: false,
      transport: (request) => server.transport(request, new AbortController().signal),
    });
    await client.activate('alice');
    await until(() => server.requests.length === 1);
    await client.deactivate();
    release();
    await until(() => of(events, 'discarded').length === 1);
    expect(client.get('rates')).toMatchObject({ status: 'idle', data: undefined });
  });

  it('reuses the cache when the same user signs in again', async () => {
    const { client, server } = setup({ channel: false });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    await client.deactivate();
    expect(client.get('rates')).toMatchObject({ status: 'idle', data: undefined, version: null });
    const release = server.hold();
    await client.activate('alice');
    expect(client.get('rates')).toMatchObject({ data: 12, source: 'cache' });
    release();
  });

  it('deletes stored data on request, including answers still on their way', async () => {
    const storage = new MemoryStorage();
    const { client, server } = setup({ storage, channel: false });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    const release = server.hold();
    void client.reload().catch(() => undefined);
    await until(() => server.requests.length === 2);
    await client.deactivate({ purge: true });
    release();
    await wait(10);
    expect(await storage.load('alice')).toEqual([]);
  });

  it('keeps data of other users out of reach', async () => {
    const storage = new MemoryStorage();
    const { client } = setup({ storage });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    const { client: other, events } = setup({ storage });
    await other.activate('bob');
    expect(of(events, 'hydrated')[0]).toMatchObject({ hits: [] });
  });

  it('clears the screen when the browser turns out to be signed in as somebody else', async () => {
    const { client, server, events } = setup({ channel: false });
    server.signedInAs = 'alice';
    await client.activate('alice');
    await client.ready();
    server.signedInAs = 'bob';
    await client.check().catch(() => undefined);
    expect(client.get('limits').data).toBeUndefined();
    expect(client.status.context).toBeNull();
    expect(of(events, 'context_mismatch')).toHaveLength(1);
  });

  it('stops asking after the session has ended and resumes after signing in', async () => {
    const { client, server, events } = setup({ fallbackIntervalMs: 10, channel: false });
    await client.activate('alice');
    await client.ready();
    server.error = new SynclithError('unauthorized', 'expired');
    await until(() => client.status.suspended);
    const count = server.requests.length;
    await wait(50);
    expect(server.requests).toHaveLength(count);
    expect(of(events, 'unauthorized')).toHaveLength(1);
    await expect(client.check()).rejects.toMatchObject({ code: 'unauthorized' });
    server.error = null;
    await client.activate('alice');
    await until(() => client.status.confirmed);
    expect(client.status.suspended).toBe(false);
  });

  it('survives rapid switching', async () => {
    const { client } = setup();
    for (let i = 0; i < 20; i += 1) {
      void client.activate(i % 2 ? 'alice' : 'bob');
      if (i % 3 === 0) await wait(1);
      if (i % 5 === 0) void client.deactivate();
    }
    await client.activate('alice');
    await client.ready();
    expect(client.status.context).toBe('alice');
    expect(client.get('rates').data).toBe(12);
  });
});

describe('data protection', () => {
  it('does not keep sensitive datasets in storage', async () => {
    const storage = new MemoryStorage();
    const { client } = setup({
      storage,
      datasets: { countries: {}, rates: {}, limits: { persist: false } },
    });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    expect((await storage.load('alice')).map((entry) => entry.name)).toEqual([
      'countries',
      'rates',
    ]);
  });

  it('refuses cached and received data with another structure', async () => {
    const storage = new MemoryStorage();
    const { client: first, server } = setup({ storage });
    await first.activate('alice');
    await first.ready();
    await until(() => !first.status.syncing);
    first.destroy();

    const { client, events } = setup({
      storage,
      server,
      channel: false,
      datasets: { countries: {}, rates: { schema: 2 }, limits: {} },
    });
    await client.activate('alice');
    expect(of(events, 'hydrated')[0]).toMatchObject({ misses: ['rates'] });
    await expect(client.load('rates')).rejects.toMatchObject({ code: 'schema_mismatch' });
    server.rows.get('rates')!.schema = 2;
    server.rows.get('rates')!.data = { vat: 12 };
    await client.check(['rates']);
    expect(client.get('rates').data).toEqual({ vat: 12 });
  });

  it('keeps the last good data when an update fails validation', async () => {
    const { client, server } = setup({
      datasets: {
        countries: {},
        rates: { validate: (data) => typeof data === 'number' },
        limits: {},
      },
    });
    await client.activate('alice');
    await until(() => client.status.confirmed && !client.status.syncing);
    server.set('rates', 'twelve');
    await until(() => client.get('rates').error !== null);
    expect(client.get('rates')).toMatchObject({ data: 12, freshness: 'stale' });
    expect(client.get('rates').error?.code).toBe('invalid_data');
    server.set('rates', 13);
    await until(() => client.get('rates').data === 13);
    expect(client.get('rates').error).toBeNull();
  });

  it('downloads again after the cache was cleared, and stores the result', async () => {
    const storage = new MemoryStorage();
    const { client, server } = setup({ storage });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    await client.clearCache();
    await until(() => !client.status.syncing);
    expect(server.requests.at(-1)!.known).toEqual({ countries: null, rates: null, limits: null });
    expect(await storage.load('alice')).toHaveLength(3);
  });

  it('restores storage that was emptied from outside', async () => {
    const storage = new MemoryStorage();
    const { client } = setup({ storage });
    await client.activate('alice');
    await client.ready();
    await until(() => !client.status.syncing);
    await storage.purge();
    await client.check();
    await until(() => !client.status.syncing);
    expect(await storage.load('alice')).toHaveLength(3);
  });

  it('a faulty listener does not stop synchronization', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, server } = setup();
    client.subscribe('rates', () => {
      throw new Error('bug in a component');
    });
    await client.activate('alice');
    await client.ready();
    server.set('rates', 16);
    await until(() => client.get('rates').data === 16);
    expect(error).toHaveBeenCalled();
  });
});

describe('critical operations', () => {
  it('refreshes exactly what the server rejected', async () => {
    const { client, server } = setup({ channel: false });
    await client.activate('alice');
    await client.ready();
    const versions = client.versions(['rates', 'limits']);
    expect(versions).toEqual({ rates: 'e1.1.0.1', limits: 'e1.1.0.1' });
    server.set('rates', 16);
    server.requests.length = 0;
    const refreshed = await client.resolveStale({
      error: { code: 'stale_reference', datasets: { rates: server.version('rates'), other: null } },
    });
    expect(refreshed).toEqual(['rates']);
    expect(client.get('rates').data).toBe(16);
    expect(Object.keys(server.requests[0]!.known)).toEqual(['rates']);
  });

  it('leaves other errors alone', async () => {
    const { client } = setup();
    for (const body of [null, 'text', {}, { error: { code: 'validation' } }]) {
      expect(await client.resolveStale(body)).toBeNull();
    }
  });

  it('reload replaces data even if the version is current', async () => {
    const { client, server } = setup({ channel: false });
    await client.activate('alice');
    await client.ready();
    server.rows.get('rates')!.data = 13; // Changed without a new version.
    await client.check();
    expect(client.get('rates').data).toBe(12);
    await client.reload(['rates']);
    expect(client.get('rates').data).toBe(13);
  });
});
