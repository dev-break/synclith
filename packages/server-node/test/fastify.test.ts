import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastify from 'fastify';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Writable } from 'node:stream';
import { pipeline, Readable, Transform } from 'node:stream';
import { createGunzip, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import type { FastifyPluginOptions } from '../src/fastify.js';
import { createFastifyPlugin } from '../src/fastify.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build, wait } from './helpers.js';
import { Client, closeAll, hello, open } from './socket-client.js';

declare module 'fastify' {
  interface FastifyRequest {
    userName: string | null;
  }
}

afterEach(closeAll);

const PREFIX = '/api/synclith';
const setup = (options: Parameters<typeof build>[0] = {}) =>
  build(options).dataset('countries', () => ['KZ']);

/** An application that finds out who is there in a hook, as with `@fastify/cookie`. */
function application(): FastifyInstance {
  const app = fastify();
  app.decorateRequest('userName', null);
  app.addHook('onRequest', async (request) => {
    request.userName = /user=(\w+)/.exec(request.headers.cookie ?? '')?.[1] ?? null;
  });
  open.push(() => app.close());
  return app;
}

const users: Record<string, User> = { alice: ALICE, bob: BOB };
const fromHook = ({ userName }: FastifyRequest) => users[userName ?? ''];

async function serve(
  sync: SynclithServer<User>,
  options: Partial<FastifyPluginOptions<User>> = {},
  app = application(),
): Promise<string> {
  await app.register(websocket);
  await app.register(createFastifyPlugin(sync, { authenticate: fromHook, ...options }), {
    prefix: PREFIX,
  });
  return app.listen({ port: 0, host: '127.0.0.1' });
}
const events = (url: string, prefix = PREFIX) => `${url.replace('http', 'ws')}${prefix}/events`;

const Cookie = 'user=alice';
const question = (sync: SynclithServer<User>) =>
  JSON.stringify({
    protocol: 1,
    context: sync.contextKey(ALICE),
    known: { countries: null },
  });
const json = { Cookie, 'Content-Type': 'application/json' };

describe('the plugin for Fastify', () => {
  it('accepts WebSockets, and sees what hooks have found', async () => {
    const sync = setup();
    const url = await serve(sync);
    const client = await new Client(events(url)).say(hello(sync));
    expect((await client.next('ready'))['versions']).toEqual(await sync.versions(ALICE));
    void sync.bump('countries');
    await client.next('changed');
    client.socket.close();
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0));

    const stranger = await new Client(events(url), {}).say(hello(sync));
    expect(await stranger.closed).toBe(4401);
  });

  it('passes on the token from the first message, and the options for sockets', async () => {
    const sync = setup();
    const seen: [string, string | undefined][] = [];
    const url = await serve(sync, {
      allowedOrigins: 'https://app.example.com',
      helloTimeoutMs: 100,
      authenticate: (request, token) => {
        seen.push([request.method, token]);
        return token === 'secret' ? ALICE : fromHook(request);
      },
    });
    const origin = (Origin: string) => new Client(events(url), { Origin });
    expect(await origin('https://evil.example.com').closed).toBe(4403);
    expect(await origin('https://app.example.com').closed).toBe(4400);
    const client = await origin('https://app.example.com').say(hello(sync, { token: 'secret' }));
    await client.next('ready');
    await fetch(`${url}${PREFIX}/manifest`, { headers: { Cookie } });
    expect(seen).toEqual([
      ['GET', 'secret'],
      ['GET', undefined],
    ]);
  });

  it('disconnects who has signed out in the meantime', async () => {
    const sync = setup({ reauthenticateIntervalMs: 30 });
    let isSignedIn = true;
    const url = await serve(sync, {
      authenticate: (request) => (isSignedIn ? fromHook(request) : null),
    });
    const client = await new Client(events(url)).say(hello(sync));
    await client.next('ready');
    isSignedIn = false;
    expect(await client.closed).toBe(4401);
  });

  it('says what is missing for WebSockets', async () => {
    const plugin = createFastifyPlugin(setup(), { authenticate: () => ALICE });
    const before = application();
    before.register(plugin, { prefix: PREFIX });
    before.register(websocket);
    await expect(before.ready()).rejects.toThrow('"@fastify/websocket", registered before');
  });

  it('answers at the address of the WebSockets like anywhere else', async () => {
    for (const webSocket of [true, false]) {
      const url = await serve(setup(), { webSocket });
      for (const method of ['GET', 'POST', 'DELETE']) {
        const response = await fetch(`${url}${PREFIX}/events`, { method, headers: { Cookie } });
        expect(response.status).toBe(404);
        expect(await response.json()).toHaveProperty('error.code', 'not_found');
      }
      const head = await fetch(`${url}${PREFIX}/events`, { method: 'HEAD' });
      expect(head.status).toBe(404);
    }
  });

  it('leaves the rest of the application alone', async () => {
    const app = application();
    app.setReplySerializer((payload) => JSON.stringify({ wrapped: payload }));
    app.post('/echo', (request) => ({ got: request.body }));
    const sync = setup();
    const url = await serve(sync, {}, app);
    const echo = await fetch(`${url}/echo`, { method: 'POST', headers: json, body: '{"a":1}' });
    expect(await echo.json()).toEqual({ wrapped: { got: { a: 1 } } });
    expect((await fetch(`${url}/api/other`)).status).toBe(404);
    const response = await fetch(`${url}${PREFIX}/sync`, {
      method: 'POST',
      headers: json,
      body: question(sync),
    });
    expect(await response.json()).toHaveProperty('changed.countries.data', ['KZ']);
  });

  it('works below a prefix with parameters, in several places at once', async () => {
    const app = application();
    await app.register(websocket);
    const sync = setup();
    const seen: unknown[] = [];
    const plugin = createFastifyPlugin(sync, {
      authenticate: (request) => {
        seen.push(request.params);
        return ALICE;
      },
    });
    await app.register(plugin, { prefix: '/t/:tenant/ref' });
    await app.register(
      async (admin) => {
        await admin.register(plugin, { prefix: '/ref/' });
      },
      { prefix: '/admin' },
    );
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    for (const path of ['/t/a%2Fb/ref/datasets/countries?x=/y', '/admin/ref/datasets/countries']) {
      const response = await fetch(`${url}${path}`);
      expect(await response.json(), path).toEqual(['KZ']);
    }
    expect(seen[0]).toHaveProperty('tenant', 'a/b');
    const client = await new Client(events(url, '/t/acme/ref')).say(hello(sync));
    await client.next('ready');
    expect(seen.at(-1)).toHaveProperty('tenant', 'acme');
  });

  it('asks who it is before it complains about a body', async () => {
    const sync = setup();
    const url = await serve(sync);
    const post = (headers: Record<string, string>, body: string) =>
      fetch(`${url}${PREFIX}/sync`, { method: 'POST', headers, body });
    for (const [body, status, code] of [
      [' '.repeat(1_000_000), 413, 'payload_too_large'],
      ['{', 400, 'bad_request'],
      ['', 400, 'bad_request'],
    ] as const) {
      expect((await post({}, body)).status).toBe(401);
      const response = await post(json, body);
      expect(response.status).toBe(status);
      expect(await response.json()).toHaveProperty('error.code', code);
    }
    // Whatever the client calls it.
    expect((await post({ Cookie }, question(sync))).status).toBe(200);
  });

  it('refuses a body that is announced as too large without waiting for it', async () => {
    const url = new URL(await serve(setup()));
    const socket = connect(Number(url.port), url.hostname);
    open.push(() => socket.destroy());
    socket.write(
      `POST ${PREFIX}/sync HTTP/1.1\r\nHost: a\r\nCookie: ${Cookie}\r\nContent-Length: 70000\r\n\r\n{`,
    );
    const [data] = (await once(socket, 'data')) as [Buffer];
    expect(String(data)).toMatch(/^HTTP\/1.1 413 /);
  });

  it.each<[string, (app: FastifyInstance) => unknown]>([
    [
      'unpack it',
      (app) =>
        app.addHook('preParsing', async (request, _reply, payload) =>
          request.headers['content-encoding'] === 'gzip' ? payload.pipe(createGunzip()) : payload,
        ),
    ],
    [
      'listen as well, like fastify-raw-body',
      (app) =>
        app.addHook('preParsing', (_request, _reply, payload, done) => {
          payload.on('data', () => undefined);
          done(null, payload);
        }),
    ],
    [
      'turn it into text',
      (app) =>
        app.addHook('preParsing', async (_request, _reply, payload) => {
          let text = '';
          for await (const chunk of payload) text += String(chunk);
          return Readable.from([text]);
        }),
    ],
    [
      'replace the result',
      (app) =>
        app.addHook('preValidation', async (request) => {
          request.body = { ...(request.body as object), traceId: 'abc' };
        }),
    ],
  ])('reads a body when hooks %s', async (_what, prepare) => {
    const app = application();
    prepare(app);
    const sync = setup();
    const authenticate = async (request: FastifyRequest) => {
      await wait(20);
      return fromHook(request);
    };
    const url = await serve(sync, { authenticate }, app);
    const response = await fetch(`${url}${PREFIX}/sync`, {
      method: 'POST',
      headers: json,
      body: question(sync),
    });
    expect(response.status).toBe(200);
  });

  it('survives a compressed body that is broken or too large', async () => {
    const app = application();
    app.addHook('preParsing', async (_request, _reply, payload) => payload.pipe(createGunzip()));
    const sync = setup();
    const url = await serve(sync, {}, app);
    const post = (body: Buffer) =>
      fetch(`${url}${PREFIX}/sync`, { method: 'POST', headers: json, body: new Uint8Array(body) });
    expect((await post(gzipSync(question(sync)))).status).toBe(200);
    expect((await post(gzipSync(' '.repeat(1_000_000)))).status).toBe(413);
    expect((await post(Buffer.from('not compressed'))).status).toBe(400);
  });

  it.each([
    ['pipe', (payload: Readable, unpacked: Writable & Readable) => payload.pipe(unpacked)],
    [
      'pipeline',
      (payload: Readable, unpacked: Writable & Readable) =>
        pipeline(payload, unpacked, () => undefined),
    ],
  ])('does not unpack more than it needs, with %s', async (_name, unpack) => {
    const app = application();
    let unpacked = 0;
    app.addHook('preParsing', async (_request, _reply, payload) => {
      const gunzip = createGunzip();
      const count = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          unpacked += chunk.length;
          done(null, chunk);
        },
      });
      unpack(payload as Readable, gunzip);
      return gunzip.pipe(count);
    });
    const url = await serve(setup(), {}, app);
    const body = new Uint8Array(gzipSync(Buffer.alloc(50_000_000)));
    for (const [headers, status] of [
      [{ 'Content-Type': 'application/json' }, 401],
      [json, 413],
    ] as const) {
      const response = await fetch(`${url}${PREFIX}/sync`, { method: 'POST', headers, body });
      expect(response.status).toBe(status);
    }
    await wait(100);
    expect(unpacked).toBeLessThan(2_000_000);
  });

  it('reads a request that a hook has paused', async () => {
    const app = application();
    app.addHook('onRequest', async ({ raw }) => {
      raw.pause();
      await wait(10);
    });
    const sync = setup();
    const url = await serve(sync, {}, app);
    const body = question(sync);
    const response = await fetch(`${url}${PREFIX}/sync`, { method: 'POST', headers: json, body });
    expect(response.status).toBe(200);
  });

  it('lets hooks look at a body that is about to be refused', async () => {
    const app = application();
    app.addHook('preValidation', async (request) => {
      if (request.method === 'POST') void (request.body as { context?: string }).context?.length;
    });
    const url = await serve(setup(), {}, app);
    const response = await fetch(`${url}${PREFIX}/sync`, {
      method: 'POST',
      headers: json,
      body: '{',
    });
    expect(response.status).toBe(400);
  });

  it('understands requests with a full address', async () => {
    const url = new URL(await serve(setup()));
    const socket = connect(Number(url.port), url.hostname);
    open.push(() => socket.destroy());
    socket.write(
      `GET http://example.com${PREFIX}/manifest HTTP/1.1\r\nHost: example.com\r\nCookie: ${Cookie}\r\n\r\n`,
    );
    const [data] = (await once(socket, 'data')) as [Buffer];
    expect(String(data)).toMatch(/^HTTP\/1.1 200 /);
  });

  it('says nothing wrong about answers without a body', async () => {
    const app = application();
    app.addHook('onRequest', async (_request, reply) => void reply.header('Vary', 'Origin'));
    const url = await serve(setup(), {}, app);
    const get = (method: string, headers = {}) =>
      fetch(`${url}${PREFIX}/datasets/countries`, { method, headers: { Cookie, ...headers } });
    const full = await get('GET');
    expect(full.headers.get('vary')).toBe('Origin, Cookie, Authorization');
    const head = await get('HEAD');
    expect(head.headers.get('content-length')).toBeNull();
    const cached = await get('GET', { 'If-None-Match': full.headers.get('etag')! });
    expect(cached.status).toBe(304);
    expect(cached.headers.get('content-length')).toBeNull();
    expect(cached.headers.get('content-type')).toBeNull();
  });

  it('is found however the router has been set up', async () => {
    const routerOptions = {
      caseSensitive: false,
      ignoreDuplicateSlashes: true,
      ignoreTrailingSlash: true,
    };
    const app = fastify({ routerOptions });
    open.push(() => app.close());
    const plugin = createFastifyPlugin(setup(), { authenticate: () => ALICE, webSocket: false });
    await app.register(plugin, { prefix: '/api//v1' });
    for (const path of ['/api/v1/manifest', '//api/v1//manifest', '/API/v1/manifest/']) {
      expect((await app.inject(path)).statusCode, path).toBe(200);
    }
    expect((await app.inject('/api/v1/datasets/')).statusCode).toBe(404);
  });

  it('keeps the context that hooks have set up, also for WebSockets', async () => {
    const context = new AsyncLocalStorage<string>();
    const app = application();
    app.addHook('onRequest', (request, _reply, done) => context.run(request.url, done));
    const sync = setup({ reauthenticateIntervalMs: 30 });
    const seen: (string | undefined)[] = [];
    const authenticate = () => {
      seen.push(context.getStore());
      return ALICE;
    };
    const url = await serve(sync, { authenticate }, app);
    const client = await new Client(events(url)).say(hello(sync));
    await client.next('ready');
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(2));
    expect(new Set(seen)).toEqual(new Set([`${PREFIX}/events`]));
  });

  it('closes its connections with the application', async () => {
    const sync = setup();
    const app = application();
    const url = await serve(sync, {}, app);
    const client = await new Client(events(url)).say(hello(sync));
    await client.next('ready');
    await app.close();
    await client.closed;
    // The server may learn a moment later than the client that both have said goodbye.
    await vi.waitFor(() => expect(sync.connections).toHaveLength(0));
  });

  it('does not wait long for clients that have lost their network', async () => {
    const sync = setup();
    const app = application();
    const client = await new Client(events(await serve(sync, {}, app))).say(hello(sync));
    await client.next('ready');
    client.socket.pause();
    const begin = Date.now();
    await app.close();
    expect(Date.now() - begin).toBeLessThan(5000);
  });
});
