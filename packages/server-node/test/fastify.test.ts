import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastify from 'fastify';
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

  it('does not read a body before it knows who has sent it', async () => {
    const sync = setup();
    const url = await serve(sync, {
      authenticate: async (request) => {
        await wait(5);
        expect((request.raw as { readableDidRead: boolean }).readableDidRead).toBe(false);
        return fromHook(request);
      },
    });
    const post = (headers: Record<string, string>, body: string) =>
      fetch(`${url}${PREFIX}/sync`, { method: 'POST', headers, body });
    expect((await post({}, ' '.repeat(1_000_000))).status).toBe(401);
    expect((await post(json, ' '.repeat(1_000_000))).status).toBe(413);
    expect((await post(json, '')).status).toBe(400);
    // Whatever the client calls it.
    expect((await post({ Cookie }, question(sync))).status).toBe(200);
  });

  it('reads what a hook has made of the body', async () => {
    const app = application();
    app.addHook('preParsing', async (request, _reply, payload) =>
      request.headers['content-encoding'] === 'gzip' ? payload.pipe(createGunzip()) : payload,
    );
    const sync = setup();
    const url = await serve(
      sync,
      {
        authenticate: async (request) => {
          await wait(20);
          return fromHook(request);
        },
      },
      app,
    );
    const post = (body: Uint8Array<ArrayBuffer>) =>
      fetch(`${url}${PREFIX}/sync`, {
        method: 'POST',
        headers: { ...json, 'Content-Encoding': 'gzip' },
        body,
      });
    expect((await post(new Uint8Array(gzipSync(question(sync))))).status).toBe(200);
    expect((await post(new Uint8Array(gzipSync(' '.repeat(1_000_000))))).status).toBe(413);
    // Fails before the user is known. That must not end the process.
    expect((await post(new Uint8Array(Buffer.from('not compressed')))).status).toBe(400);
  });

  it('closes its connections with the application', async () => {
    const sync = setup();
    const app = application();
    const url = await serve(sync, {}, app);
    const client = await new Client(events(url)).say(hello(sync));
    await client.next('ready');
    await app.close();
    await client.closed;
    expect(sync.connections).toHaveLength(0);
  });
});
