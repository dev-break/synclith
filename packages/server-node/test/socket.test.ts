import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect as connectSocket } from 'node:net';
import websocket from '@fastify/websocket';
import fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { SynclithServer } from '../src/core.js';
import type { SocketTransport } from '../src/socket.js';
import { ProtocolError } from '../src/errors.js';
import { openSocketSession } from '../src/socket.js';
import type { AttachOptions } from '../src/ws.js';
import { attachWebSocket, serveWebSocket } from '../src/ws.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build, wait } from './helpers.js';

const BASE = '/api/synclith';
const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

const users = (): Record<string, User> => ({ alice: ALICE, bob: BOB });
const setup = (options: Parameters<typeof build>[0] = {}) =>
  build(options)
    .dataset('countries', () => [])
    .dataset('payroll', { access: ({ role }) => role === 'manager', load: () => [] });

function fromCookie(known = users()) {
  return ({ headers }: { headers: { cookie?: string | undefined } }): User | null => {
    const name = /user=(\w+)/.exec(headers.cookie ?? '')?.[1] ?? '';
    if (name === 'banned') throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
    if (name === 'broken') throw new Error('the session store is down');
    return known[name] ?? null;
  };
}

async function serve(
  sync: SynclithServer<User>,
  options: Partial<AttachOptions<User>> = {},
): Promise<{ url: string; server: Server; detach: () => void }> {
  const server = createServer();
  const detach = attachWebSocket(server, sync, {
    basePath: BASE,
    authenticate: fromCookie(),
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(() => {
    detach();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}`, server, detach };
}

/** A client that is not the library, to see exactly what goes over the wire. */
class Client {
  readonly messages: Record<string, unknown>[] = [];
  readonly closed: Promise<number>;
  readonly socket: WebSocket;

  constructor(url: string, headers: Record<string, string> = { Cookie: 'user=alice' }) {
    this.socket = new WebSocket(url, { headers });
    this.socket.on('message', (data) =>
      this.messages.push(JSON.parse(String(data)) as Record<string, unknown>),
    );
    this.closed = new Promise((resolve, reject) => {
      this.socket.on('close', (code) => resolve(code));
      this.socket.on('error', reject);
    });
    this.closed.catch(() => undefined);
    open.push(() => this.socket.terminate());
  }

  async say(message: unknown): Promise<this> {
    if (this.socket.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => this.socket.once('open', resolve));
    }
    this.socket.send(
      typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message),
    );
    return this;
  }

  async next(type: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const index = this.messages.findIndex((message) => message['type'] === type);
      if (index >= 0) return this.messages.splice(0, index + 1)[index]!;
      if (Date.now() > deadline) throw new Error(`No "${type}" has arrived`);
      await wait(2);
    }
  }
}

const hello = (sync: SynclithServer<User>, changes: object = {}) => ({
  type: 'hello',
  protocol: 1,
  context: sync.contextKey(ALICE),
  ...changes,
});

describe('WebSockets of a Node.js server', () => {
  it('deliver ready, changes and pings', async () => {
    const sync = setup({ heartbeatIntervalMs: 30 });
    const { url } = await serve(sync);
    const client = await new Client(`${url}/events`).say(hello(sync));
    const ready = await client.next('ready');
    expect(ready).toEqual({
      type: 'ready',
      protocol: 1,
      heartbeat: 0.03,
      versions: await sync.versions(ALICE),
    });
    void sync.bump('countries');
    const { countries } = await sync.versions(ALICE);
    expect(await client.next('changed')).toEqual({ type: 'changed', versions: { countries } });
    expect(await client.next('ping')).toEqual({ type: 'ping' });
    client.socket.close();
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0));
  });

  it.each([
    ['not a hello', { type: 'hi' }, 'alice', undefined, 4400],
    ['another protocol', { protocol: 9 }, 'alice', undefined, 4400],
    ['nobody', {}, 'nobody', undefined, 4401],
    ['somebody banned', {}, 'banned', undefined, 4401],
    ['another user', {}, 'bob', undefined, 4409],
    ['another website', {}, 'alice', 'https://evil.example', 4403],
    ['an opaque origin', {}, 'alice', 'null', 4403],
    ['a token that is no text', { token: { alice: 1 } }, 'alice', undefined, 4400],
    ['an error of the application', {}, 'broken', undefined, 1011],
  ])('refuse %s', async (_what, changes, name, origin, code) => {
    const sync = setup();
    const { url } = await serve(sync);
    const client = new Client(`${url}/events`, {
      Cookie: `user=${name}`,
      ...(origin ? { Origin: origin } : {}),
    });
    await client.say(hello(sync, changes)).catch(() => undefined);
    expect(await client.closed).toBe(code);
    expect(client.messages).toEqual([]);
    expect(sync.connections).toEqual([]);
  });

  it('refuse garbage, and whoever says nothing', async () => {
    const sync = setup();
    const { url } = await serve(sync, { helloTimeoutMs: 40 });
    const garbage = [
      'not json',
      '[]',
      '['.repeat(10_000),
      JSON.stringify({ ...hello(sync), x: 'y'.repeat(20_000) }),
      Buffer.from(JSON.stringify(hello(sync))),
    ];
    for (const message of garbage) {
      expect(await (await new Client(`${url}/events`).say(message)).closed).toBe(4400);
    }
    expect(await new Client(`${url}/events`).closed).toBe(4400);
    const huge = await new Client(`${url}/events`).say('x'.repeat(100_000));
    expect(await huge.closed).toBe(1009);
  });

  it('accept the origin they are served from, or those that are allowed', async () => {
    const sync = setup();
    const { url } = await serve(sync);
    const { host } = new URL(url);
    const own = new Client(`${url}/events`, { Cookie: 'user=alice', Origin: `http://${host}` });
    await (await own.say(hello(sync))).next('ready');

    for (const allowedOrigins of ['https://app.example.com', ['https://app.example.com']]) {
      const other = await serve(sync, { allowedOrigins });
      const connect = (Origin: string) =>
        new Client(`${other.url}/events`, { Cookie: 'user=alice', Origin });
      await (await connect('https://app.example.com').say(hello(sync))).next('ready');
      // Both are parts of the allowed origin, and the first can be registered by anybody.
      for (const origin of ['https://app.example.co', 'https', `http://${host}`]) {
        expect(await connect(origin).closed, origin).toBe(4403);
      }
    }
  });

  it('take the token from the first message', async () => {
    const sync = setup();
    const { url } = await serve(sync, {
      authenticate: async (_request, token) => users()[token ?? ''],
    });
    const right = await new Client(`${url}/events`, {}).say(hello(sync, { token: 'alice' }));
    await right.next('ready');
    for (const changes of [{ token: 'wrong' }, {}, { token: null }]) {
      const wrong = await new Client(`${url}/events`, {}).say(hello(sync, changes));
      expect(await wrong.closed).toBe(4401);
    }
  });

  it('are closed when the session ends', async () => {
    const sync = setup();
    const known = users();
    const { url } = await serve(sync, { authenticate: fromCookie(known) });
    const client = await new Client(`${url}/events`).say(hello(sync));
    await client.next('ready');
    delete known['alice'];
    void sync.accessChanged('acme:alice');
    expect(await client.closed).toBe(4401);
  });

  it('ignore whatever clients say later', async () => {
    const sync = setup();
    const { url } = await serve(sync);
    const client = await new Client(`${url}/events`).say(hello(sync));
    await client.next('ready');
    await client.say('nonsense');
    await client.say(hello(sync, { context: 'x' }));
    void sync.bump('countries');
    await client.next('changed');
    expect(sync.connections).toHaveLength(1);
  });

  it('are given up when a client no longer answers', async () => {
    const sync = setup();
    const { url } = await serve(sync, { pingIntervalMs: 30 });
    const [alive, frozen] = [new Client(`${url}/events`), new Client(`${url}/events`)];
    await (await alive.say(hello(sync))).next('ready');
    await (await frozen.say(hello(sync))).next('ready');
    // The connection stays open, but nothing is read any more, as after a loss of the network.
    (frozen.socket as unknown as { _socket: { pause(): void } })._socket.pause();
    await vi.waitFor(() => expect(sync.connections).toHaveLength(1), { timeout: 2000 });
    await wait(80);
    expect(sync.connections).toHaveLength(1);
    void sync.bump('countries');
    await alive.next('changed');
  });

  it('leave other addresses to others', async () => {
    const sync = setup();
    const { url, server } = await serve(sync);
    await expect(new Client(`${url}/other`).closed).rejects.toThrow(/404/);
    server.on('upgrade', (request, socket) => {
      if (request.url?.endsWith('/other')) socket.end('HTTP/1.1 418 Teapot\r\n\r\n');
    });
    await expect(new Client(`${url}/other`).closed).rejects.toThrow(/418/);
    await (await new Client(`${url}/events?from=test`).say(hello(sync))).next('ready');
  });

  it('survive clients that break off right after asking for a WebSocket', async () => {
    const crashes: unknown[] = [];
    const onCrash = (error: unknown) => crashes.push(error);
    process.on('uncaughtException', onCrash);
    try {
      for (const others of [false, true]) {
        const { url, server } = await serve(setup());
        // Somebody else who listens as well, and only gets around to it a moment later.
        if (others) {
          server.on('upgrade', (_request, stream) => setTimeout(() => stream.destroy(), 20));
        }
        const { port, hostname } = new URL(url);
        for (const path of ['/', `${BASE}/other`, `${BASE}/events`]) {
          for (let index = 0; index < 5; index += 1) {
            const socket = connectSocket(Number(port), hostname);
            socket.on('error', () => undefined);
            await new Promise<void>((resolve) => socket.on('connect', resolve));
            socket.write(
              `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`,
            );
            socket.resetAndDestroy();
          }
        }
        await wait(50);
      }
      expect(crashes).toEqual([]);
    } finally {
      process.off('uncaughtException', onCrash);
    }
  });

  it('do not let clients collect connections that were refused', async () => {
    const { url, server } = await serve(setup());
    const { port, hostname } = new URL(url);
    const count = () =>
      new Promise((resolve) => server.getConnections((_error, open) => resolve(open)));
    const sockets = Array.from({ length: 5 }, () => {
      // Keeps its own half open, whatever the server does.
      const socket = connectSocket({ port: Number(port), host: hostname, allowHalfOpen: true });
      socket.on('error', () => undefined).resume();
      socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
      return socket;
    });
    await wait(30);
    await expect.poll(count).toBe(0);
    for (const socket of sockets) socket.destroy();
  });

  it('can be attached to a server more than once, at different addresses', async () => {
    const [one, two] = [setup(), setup()];
    const { url, server, detach } = await serve(one);
    const options = { authenticate: fromCookie() };
    const detachOther = attachWebSocket(server, two, { ...options, basePath: '/other/' });
    expect(() => attachWebSocket(server, two, { ...options, basePath: BASE })).toThrow(/already/);
    const other = url.replace(BASE, '/other');
    await (await new Client(`${url}/events`).say(hello(one))).next('ready');
    await (await new Client(`${other}/events`).say(hello(two))).next('ready');
    await expect(new Client(`${url}/nothing`).closed).rejects.toThrow(/404/);
    detach();
    await expect(new Client(`${url}/events`).closed).rejects.toThrow(/404/);
    await (await new Client(`${other}/events`).say(hello(two))).next('ready');
    detachOther();
    expect(server.listenerCount('upgrade')).toBe(0);
  });

  it('do not wait long for clients that never say goodbye', async () => {
    const sync = setup();
    const { url, detach } = await serve(sync);
    const client = await new Client(`${url}/events`).say(hello(sync));
    await client.next('ready');
    (client.socket as unknown as { _socket: { pause(): void } })._socket.pause();
    const started = Date.now();
    detach();
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0), { timeout: 5000 });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('say goodbye when the server shuts down', async () => {
    const sync = setup();
    const { url, server, detach } = await serve(sync);
    const client = await new Client(`${url}/events`).say(hello(sync));
    await client.next('ready');
    detach();
    expect(await client.closed).toBe(1001);
    expect(server.listenerCount('upgrade')).toBe(0);
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0));
  });

  it('work inside of Fastify', async () => {
    const sync = setup();
    const app = fastify();
    await app.register(websocket);
    app.get(`${BASE}/events`, { websocket: true }, (socket, request) =>
      serveWebSocket(sync, socket, request.raw, { authenticate: fromCookie() }),
    );
    open.push(() => app.close());
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const client = await new Client(`${url.replace('http', 'ws')}${BASE}/events`).say(hello(sync));
    await client.next('ready');
    expect(sync.connections).toHaveLength(1);
    client.socket.close();
    await client.closed;
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0));
  });
});

describe('sessions of other WebSocket libraries', () => {
  function connect(
    sync: SynclithServer<User>,
    authenticate: () => User | null | Promise<User | null> = () => ALICE,
    send: SocketTransport['send'] = () => undefined,
  ) {
    const transport = { send: vi.fn(send), close: vi.fn() };
    const session = openSocketSession(sync, transport, {
      authenticate,
      origin: null,
      host: null,
    });
    return { transport, session };
  }

  it('end quietly when the client leaves during authentication', async () => {
    const sync = setup();
    let finish!: (user: User) => void;
    const { transport, session } = connect(
      sync,
      () => new Promise((resolve) => (finish = resolve)),
    );
    session.receive(JSON.stringify(hello(sync)));
    session.end();
    finish(ALICE);
    await wait(10);
    expect(transport.send).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
    expect(sync.connections).toEqual([]);
  });

  it('are closed when the application ends the connection', async () => {
    const sync = setup();
    const { transport, session } = connect(sync);
    session.receive(JSON.stringify(hello(sync)));
    await vi.waitFor(() => expect(transport.send).toHaveBeenCalled());
    sync.connections[0]!.close();
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledWith(1011, 'Delivery ended'));
  });

  it('are closed with a reason that fits into the frame', async () => {
    const sync = setup();
    const { transport, session } = connect(sync, () => {
      throw new ProtocolError('odd', 'ü'.repeat(200));
    });
    session.receive(JSON.stringify(hello(sync)));
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalled());
    const [code, reason] = transport.close.mock.calls[0] as [number, string];
    expect(code).toBe(4400);
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
  });

  it('stop looking after a socket that was closed from the start', async () => {
    const socket = {
      bufferedAmount: 0,
      on: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      ping: vi.fn(),
      terminate: vi.fn(),
    };
    const request = { headers: {} } as never;
    serveWebSocket(setup(), socket, request, { authenticate: () => ALICE, pingIntervalMs: 5 });
    await wait(60);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('are closed when messages cannot be delivered', async () => {
    const sync = setup();
    const { transport, session } = connect(sync, undefined, () => {
      throw new Error('not connected');
    });
    session.receive(JSON.stringify(hello(sync)));
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledWith(1011, 'Delivery ended'));
    expect(sync.connections).toEqual([]);
  });

  it('do not trust an origin without a host', () => {
    const sync = setup();
    for (const [origin, host, accepted] of [
      ['null', undefined, false],
      ['null', '', false],
      ['null', 'null', false],
      ['https://App.example', 'app.example', true],
      ['https://app.example:8443', 'app.example:8443', true],
      ['https://app.example', 'app.example:8443', false],
      ['https://app.example/x', 'app.example', false],
      [undefined, 'app.example', true],
    ] as const) {
      const transport = { send: vi.fn(), close: vi.fn() };
      openSocketSession(sync, transport, { authenticate: () => ALICE, origin, host }).end();
      expect(transport.close.mock.calls, `${origin} at ${host}`).toEqual(
        accepted ? [] : [[4403, 'Origin not allowed']],
      );
    }
  });
});
