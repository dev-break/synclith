import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '../src/channel.js';
import { externalChannel, webSocketChannel } from '../src/channel.js';
import type { SynclithOptions } from '../src/client.js';
import { createSynclith } from '../src/client.js';
import type { SynclithClient } from '../src/client.js';
import { SynclithError } from '../src/errors.js';
import { Slot } from '../src/slot.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { SafeStorage } from '../src/storage/safe.js';
import { httpTransport } from '../src/transport.js';
import { FakeServer, until, wait } from './fake-server.js';

/** Defects found by an audit before the first release. Each test failed at that time. */

type Data = { a: string; b: string };

const clients: SynclithClient<Data>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let namespace = 0;

function create(server: FakeServer, options: Partial<SynclithOptions<Data>> = {}) {
  const client = createSynclith<Data>({
    datasets: { a: {}, b: {} },
    namespace: `regression-${namespace++}`,
    transport: server.transport,
    channel: false,
    storage: 'memory',
    tabs: false,
    notificationDelayMs: 1,
    ...options,
  });
  clients.push(client);
  return client;
}

const idle = (client: SynclithClient<Data>) =>
  until(() => client.status.confirmed && !client.status.syncing, 'idle client');

describe('listeners that end the session', () => {
  const setup = async () => {
    const server = new FakeServer({ a: 'a of alice', b: 'b of alice' });
    const client = create(server);
    const release = server.hold();
    await client.activate('alice');
    await until(() => server.requests.length === 1);
    return { server, client, release };
  };

  it('do not leave data of the previous user behind', async () => {
    const { server, client, release } = await setup();
    client.onEvent((event) => event.type === 'updated' && void client.deactivate());
    release();
    await until(() => client.status.context === null);
    server.hold();
    await client.activate('bob');
    for (const name of ['a', 'b'] as const) {
      expect(client.get(name)).toMatchObject({ data: undefined, version: null, status: 'loading' });
    }
  });

  it('do not show data of the previous user when switching to another one', async () => {
    const { server, client, release } = await setup();
    const seenAfterSwitch: unknown[] = [];
    client.subscribe('a', ({ data }) => {
      if (data === undefined || client.status.context !== 'alice') return;
      server.hold();
      void client.activate('bob');
    });
    // Registered later, so it is called after the listener above has switched the user.
    client.subscribe('a', ({ data }) => seenAfterSwitch.push(data));
    client.subscribe('b', ({ data }) => seenAfterSwitch.push(data));
    release();
    await until(() => client.status.context === 'bob');
    await wait(5);
    expect(client.get('b').data).toBeUndefined();
    expect(seenAfterSwitch.every((data) => data === undefined)).toBe(true);
  });

  it('do not leave timers running', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const client = create(server, { fallbackIntervalMs: 5 });
    client.onEvent((event) => event.type === 'hydrated' && client.destroy());
    await client.activate('alice');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await wait(40);
    expect(timers.mock.calls.filter(([, delay]) => delay === 5)).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });
});

describe('validators that end the session', () => {
  it('do not carry the answer they were given over to the next user', async () => {
    const server = new FakeServer({ a: 'a of alice', b: 'b of alice' });
    let switched = false;
    const client: SynclithClient<Data> = create(server, {
      datasets: {
        a: {
          validate: () => {
            if (!switched) {
              switched = true;
              server.hold();
              void client.activate('bob');
            }
            return true;
          },
        },
        b: {},
      },
    });
    await client.activate('alice');
    await until(() => client.status.context === 'bob');
    await wait(5);
    for (const name of ['a', 'b'] as const) {
      expect(client.get(name)).toMatchObject({ data: undefined, version: null });
    }
  });
});

describe('verify-first', () => {
  const datasets = { a: { policy: 'verify-first' as const, preload: false }, b: {} };

  async function withOldCopy() {
    const server = new FakeServer({ a: 'old', b: 'x' });
    const storage = new MemoryStorage();
    const entry = { name: 'a', version: server.version('a'), data: 'old', storedAt: 1 };
    await storage.write(
      'alice',
      { ...entry, confirmedAt: Date.now() - 86_400_000 },
      {
        base: null,
        generation: 0,
      },
    );
    return { server, storage };
  }

  it('does not trust a stored confirmation from before the connection', async () => {
    const { server, storage } = await withOldCopy();
    const client = create(server, { datasets, storage, channel: server.channel });
    await client.activate('alice');
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    const release = server.hold();
    const loading = client.load('a');
    await wait(10);
    expect(client.get('a')).toMatchObject({ status: 'loading', data: undefined });
    expect(client.versions(['a'])).toEqual({ a: null });
    release();
    expect(await loading).toBe('old');
  });

  it('remembers changes announced before the dataset was used', async () => {
    const { server, storage } = await withOldCopy();
    const client = create(server, { datasets, storage, channel: server.channel });
    await client.activate('alice');
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    await storage.confirm('alice', new Map([['a', server.version('a')]]), Date.now());
    server.set('a', 'new');
    const seen: unknown[] = [];
    client.subscribe('a', ({ data }) => seen.push(data));
    expect(await client.load('a')).toBe('new');
    expect(seen).not.toContain('old');
  });

  it('never shows the old value while reconnecting', async () => {
    const server = new FakeServer({ a: 'old', b: 'x' });
    const client = create(server, {
      datasets: { a: { policy: 'verify-first' }, b: {} },
      channel: server.channel,
      confirmationTtlMs: 5,
      fallbackIntervalMs: 0,
    });
    await client.activate('alice');
    await idle(client);
    server.acceptConnections = false;
    server.dropConnections();
    server.set('a', 'new');
    await until(() => client.get('a').status === 'loading');
    const seen: unknown[] = [];
    client.subscribe('a', ({ data }) => seen.push(data));
    server.acceptConnections = true;
    await until(() => client.get('a').data === 'new');
    expect(seen).not.toContain('old');
  });

  it('withdraws a dataset that is gone even if requests fail', async () => {
    const server = new FakeServer({ a: 'secret', b: 'x' });
    const client = create(server, {
      datasets: { a: { policy: 'verify-first' }, b: {} },
      channel: server.channel,
    });
    await client.activate('alice');
    await idle(client);
    server.error = new SynclithError('network', 'down');
    server.rows.delete('a');
    server.send({ type: 'manifest', versions: server.versions() });
    await wait(10);
    expect(client.get('a').data).toBeUndefined();
  });

  it('waits for a change announced during the request instead of failing', async () => {
    const server = new FakeServer({ a: 'one', b: 'x' });
    const client = create(server, {
      datasets: { a: { policy: 'verify-first' }, b: {} },
      channel: server.channel,
    });
    const release = server.hold();
    await client.activate('alice');
    const loading = client.load('a');
    await until(() => client.status.connection === 'connected' && server.requests.length === 1);
    server.set('a', 'two');
    release();
    expect(await loading).toBe('two');
  });
});

describe('time', () => {
  it('ignores confirmations from a clock that was ahead', async () => {
    const server = new FakeServer({ a: 'old', b: 'x' });
    const storage = new MemoryStorage();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => performance.timeOrigin + 3.2e10);
    const first = create(server, { storage });
    await first.activate('alice');
    await first.ready();
    await until(() => !first.status.syncing);
    first.destroy();
    now.mockRestore();
    server.set('a', 'new');
    const second = create(server, { storage });
    await second.activate('alice');
    await until(() => second.get('a').data === 'new');
    const [entry] = await storage.load('alice');
    expect(entry!.confirmedAt).toBeLessThanOrEqual(Date.now());
  });
});

describe('expired credentials', () => {
  it('get a new token and reconnect if the connection had been accepted', async () => {
    vi.useFakeTimers();
    const sockets: { onmessage?: (e: unknown) => void; onclose?: (e: unknown) => void }[] = [];
    const down = vi.fn();
    const token = vi.fn(async () => 'fresh');
    webSocketChannel({
      url: 'ws://localhost/events',
      token,
      create: () => {
        const socket: (typeof sockets)[number] & object = Object.assign(
          {},
          { close() {}, send() {} },
        );
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    })({ context: 'c', connecting: vi.fn(), message: vi.fn(), down });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage!({ data: '{"type":"ready","versions":{}}' });
    sockets[0]!.onclose!({ code: 4401 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(token).toHaveBeenCalledTimes(2);
    // Refusing the handshake itself is final.
    sockets[1]!.onclose!({ code: 4401 });
    expect(down).toHaveBeenLastCalledWith(null, expect.objectContaining({ code: 'unauthorized' }));
  });

  it('do not block the client if the headers callback never answers', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const client = create(server, {
      transport: httpTransport({
        baseUrl: '/api',
        headers: () => new Promise(() => undefined),
        timeoutMs: 20,
      }),
    });
    await client.activate('alice');
    await expect(client.load('a')).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('purging', () => {
  it('works after the server has ended the session', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const storage = new MemoryStorage();
    const client = create(server, { storage });
    await client.activate('alice');
    await idle(client);
    server.signedInAs = 'bob';
    await client.check().catch(() => undefined);
    expect(await storage.load('alice')).toHaveLength(2);
    await client.deactivate({ purge: true });
    expect(await storage.load('alice')).toHaveLength(0);
  });

  it('includes storage the client has given up on, and reports failure', async () => {
    const primary = new MemoryStorage();
    vi.spyOn(primary, 'load').mockRejectedValueOnce(new Error('temporary failure'));
    const purge = vi.spyOn(primary, 'purge');
    const storage = new SafeStorage(primary, vi.fn());
    await storage.load('alice');
    await storage.purge('alice');
    expect(purge).toHaveBeenCalledWith('alice');
    purge.mockRejectedValueOnce(new Error('disk'));
    await expect(storage.purge('alice')).rejects.toThrow('disk');
  });
});

describe('storage of earlier releases', () => {
  it('is cleaned of datasets that may no longer be stored', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const storage = new MemoryStorage();
    const first = create(server, { storage });
    await first.activate('alice');
    await idle(first);
    first.destroy();
    const second = create(server, { storage, datasets: { a: { persist: false }, b: {} } });
    await second.activate('alice');
    await idle(second);
    await wait(5);
    expect((await storage.load('alice')).map(({ name }) => name)).toEqual(['b']);
  });
});

describe('load()', () => {
  it('serves a lazy dataset from the cache while the server is down', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const storage = new MemoryStorage();
    const first = create(server, { storage });
    await first.activate('alice');
    await idle(first);
    first.destroy();
    server.error = new SynclithError('network', 'down');
    const second = create(server, { storage, datasets: { a: { preload: false }, b: {} } });
    await second.activate('alice');
    expect(await second.load('a')).toBe('1');
    expect(second.get('a').source).toBe('cache');
  });
});

describe('a session that ends', () => {
  it('releases everybody who is waiting for data', async () => {
    const server = new FakeServer({ a: 'one', b: 'x' });
    const client = create(server, {
      datasets: { a: { policy: 'verify-first' }, b: {} },
      channel: server.channel,
    });
    await client.activate('alice');
    await idle(client);
    // A newer version is announced but never delivered, so "a" is withheld.
    const [epoch, schema, scope] = server.version('a').split('.');
    server.send({ type: 'changed', versions: { a: `${epoch}.${schema}.${scope}.9` } });
    const loading = client.load('a');
    await until(() => client.get('a').status === 'loading' && server.requests.length >= 2);
    server.error = new SynclithError('unauthorized', 'expired');
    await client.check(['b']).catch(() => undefined);
    await expect(loading).rejects.toMatchObject({ code: 'unauthorized' });
  });
});

describe('lagging replicas', () => {
  it('are asked again soon', async () => {
    const server = new FakeServer({ a: 'v1', b: 'x' });
    const client = create(server);
    server.set('a', 'v2');
    await client.activate('alice');
    await idle(client);
    const row = server.rows.get('a')!;
    row.revision = 1;
    await client.check(['a']).catch(() => undefined);
    expect(client.get('a').error?.code).toBe('server_behind');
    row.revision = 3;
    row.data = 'v3';
    await until(() => client.get('a').data === 'v3');
  });
});

describe('externalChannel', () => {
  it('can be connected before the context is activated', async () => {
    const server = new FakeServer({ a: '1', b: '1' });
    const socket = externalChannel();
    const client = create(server, { channel: socket.channel });
    socket.push({ type: 'ready', versions: server.versions() });
    server.set('a', '2');
    socket.push({ type: 'changed', versions: { a: server.version('a') } });
    await client.activate('alice');
    await until(() => client.status.connection === 'connected');
    await idle(client);
    expect(client.get('a').data).toBe('2');
  });
});

describe('a channel that cannot connect', () => {
  /** Fails at once and tries again, like behind a proxy that does not pass WebSockets on. */
  const unreachable =
    (retryMs: number): Channel =>
    (events) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const attempt = () => {
        events.connecting();
        events.down(retryMs);
        timer = setTimeout(attempt, retryMs);
      };
      attempt();
      return { wake() {}, close: () => clearTimeout(timer) };
    };

  it('does not keep the client from polling', async () => {
    vi.useFakeTimers();
    const server = new FakeServer({ a: 'old', b: 'b' });
    server.notify = false;
    const client = create(server, { channel: unreachable(10_000), fallbackIntervalMs: 30_000 });
    await client.activate('alice');
    await vi.advanceTimersByTimeAsync(100);
    expect(client.get('a').data).toBe('old');
    server.set('a', 'new');
    // Every attempt to connect used to start the interval again, so it never ran out.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(client.get('a').data).toBe('new');
  });
});

describe('a dataset the server has withdrawn', () => {
  it('is not brought back by what another tab stores late', async () => {
    const server = new FakeServer({ a: 'restricted', b: 'b' });
    const storage = new MemoryStorage();
    const tabs = `regression-withdrawn-${namespace++}`;
    const client = create(server, {
      channel: server.channel,
      storage,
      tabs: true,
      namespace: tabs,
    });
    await client.activate('alice');
    await until(() => client.status.connection === 'connected', 'connection');
    await idle(client);
    const version = server.version('a');
    const askedAt = Date.now();
    await wait(5);

    server.rows.delete('a');
    server.send({ type: 'manifest', versions: server.versions() });
    await until(() => client.get('a').status === 'unavailable' && !client.status.syncing);
    expect((await storage.load('alice')).map(({ name }) => name)).toEqual(['b']);

    // Another tab asked before access was revoked. Its answer arrives and is stored now.
    const { generation } = await storage.inspect('alice', ['a']);
    await storage.write(
      'alice',
      { name: 'a', version, data: 'restricted', storedAt: Date.now(), confirmedAt: askedAt },
      { base: version, generation },
    );
    const before = server.requests.length;
    const other = new BroadcastChannel(`synclith:${tabs}`);
    other.postMessage({ type: 'stored', context: 'alice', names: ['a'] });
    await until(() => server.requests.length > before, 'a question to the server');
    other.close();
    await until(() => !client.status.syncing);
    await wait(20);
    expect(client.get('a')).toMatchObject({ status: 'unavailable', data: undefined });
    expect((await storage.load('alice')).map(({ name }) => name)).toEqual(['b']);
  });

  it('loses a stored copy that never made it into memory', async () => {
    const server = new FakeServer({ b: 'b' });
    const storage = new MemoryStorage();
    await storage.write(
      'alice',
      { name: 'a', version: 'e1.1.0.5', data: 'restricted', storedAt: 1, confirmedAt: 1 },
      { base: null, generation: 0 },
    );
    // Stored with structure 1, which this build no longer reads.
    const client = create(server, { datasets: { a: { schema: 2 }, b: {} }, storage });
    await client.activate('alice');
    await until(() => client.get('a').status === 'unavailable' && !client.status.syncing);
    await wait(20);
    expect((await storage.load('alice')).map(({ name }) => name)).toEqual(['b']);
  });
});

describe('durations no timer can hold', () => {
  it.each([
    { fallbackIntervalMs: Infinity },
    { fallbackIntervalMs: 2 ** 31 },
    { confirmationTtlMs: Infinity },
  ])('do not become a busy loop: %o', async (options) => {
    const server = new FakeServer({ a: 'a', b: 'b' });
    const client = create(server, options);
    await client.activate('alice');
    await idle(client);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const before = server.requests.length;
    await wait(100);
    expect(server.requests.length).toBe(before);
    expect(timers.mock.calls.length).toBeLessThan(10);
  });
});

describe('dataset options', () => {
  it('keep their defaults where a property is present but undefined', () => {
    const options = { policy: undefined, preload: undefined, persist: undefined };
    expect(new Slot('a', options as never).options).toMatchObject({
      policy: 'cache-first',
      preload: true,
      persist: true,
    });
  });
});

describe('a message to other tabs that cannot be sent', () => {
  it('does not keep sign-out from clearing the screen', async () => {
    const server = new FakeServer({ a: 'a of alice', b: 'b of alice' });
    const client = create(server, { tabs: true });
    await client.activate('alice');
    await client.ready();
    // Closes the BroadcastChannel. Sending on it throws from now on.
    client.destroy();
    await client.activate('alice');
    await client.ready();
    await client.deactivate();
    expect(client.status.context).toBeNull();
    expect(client.get('a').data).toBeUndefined();
  });
});

describe('a session that was refused', () => {
  const refuse = async (options: Partial<SynclithOptions<Data>> = {}) => {
    const server = new FakeServer({ a: 'a', b: 'b' });
    const client = create(server, { channel: server.channel, ...options });
    await client.activate('alice');
    await client.ready();
    await until(() => client.status.connection === 'connected' && !client.status.syncing);
    server.error = new SynclithError('unauthorized', 'The session has ended');
    await client.check().catch(() => undefined);
    expect(client.status.suspended).toBe(true);
    return { server, client };
  };

  it('does not keep data confirmed for good', async () => {
    const { client } = await refuse({
      datasets: { a: { policy: 'verify-first' }, b: {} },
      confirmationTtlMs: 40,
    });
    // Nobody is going to say so. The time alone has to be enough.
    await until(() => client.get('a').status === 'error');
    expect(client.get('a').data).toBeUndefined();
    expect(client.get('b')).toMatchObject({ status: 'ready', freshness: 'unconfirmed' });
    expect(client.status.confirmed).toBe(false);
  });

  it('does not let a dataset load forever that is needed only now', async () => {
    const { server, client } = await refuse({ datasets: { a: {}, b: { preload: false } } });
    const requests = server.requests.length;
    client.subscribe('b', () => undefined);
    expect(client.get('b')).toMatchObject({ status: 'error', error: { code: 'unauthorized' } });
    expect(server.requests).toHaveLength(requests);
    server.error = null;
    await client.activate('alice');
    await until(() => client.get('b').data === 'b');
    expect(client.get('b').error).toBeNull();
  });

  it('still shows a copy from the cache to whoever asks later', async () => {
    const storage = new MemoryStorage();
    const datasets = { a: {}, b: { preload: false } };
    const first = create(new FakeServer({ a: 'a', b: 'stored' }), { storage, datasets });
    await first.activate('alice');
    await first.load('b');
    await idle(first);
    const { client } = await refuse({ storage, datasets });
    client.subscribe('b', () => undefined);
    await until(() => client.get('b').status === 'ready');
    expect(client.get('b')).toMatchObject({ data: 'stored', error: { code: 'unauthorized' } });
  });
});
