import { once } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import express from 'express';
import fastify from 'fastify';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import { StaleReferenceError } from '../src/errors.js';
import { createFastifyPlugin } from '../src/fastify.js';
import { createFetchHandler } from '../src/fetch.js';
import { Body, createProtocolHandler } from '../src/http.js';
import { createNodeHandler } from '../src/node.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build, wait } from './helpers.js';

const USERS: Record<string, User> = { alice: ALICE, bob: BOB };
const BASE = '/api/synclith';
const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

/** Cookies as a browser sends them. "banned" makes the application throw, as frameworks do. */
function userOf(header: string | null | undefined): User | null {
  const name = /user=(\w+)/.exec(header ?? '')?.[1];
  if (name === 'banned') throw Object.assign(new Error('Forbidden'), { status: 403 });
  if (name === 'broken') throw new Error('the session store is down');
  // As `cookie && lookup(cookie)` does without a cookie.
  if (name === 'empty') return '' as never;
  if (name === 'false') return false as never;
  return USERS[name ?? ''] ?? null;
}

const setup = () =>
  build()
    .dataset('countries', () => [{ name: "Côte d'Ivoire" }])
    .dataset('payroll', { access: ({ role }) => role === 'manager', load: () => [] })
    .dataset('a/b', () => 'slash');

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

type Start = (sync: SynclithServer<User>) => Promise<string>;

/** The same endpoints, as every framework offers them. */
const FRAMEWORKS: Record<string, Start> = {
  'node:http': (sync) =>
    listen(
      createServer(
        createNodeHandler(sync, {
          basePath: BASE,
          authenticate: (request) => userOf(request.headers.cookie),
        }),
      ),
    ),
  Express: (sync) => {
    const app = express();
    app.use(
      BASE,
      createNodeHandler(sync, { authenticate: (request) => userOf(request.headers.cookie) }),
    );
    return listen(createServer(app));
  },
  'Express after express.json(), as in NestJS': (sync) => {
    const app = express();
    app.use(express.json({ strict: false }));
    app.use(
      BASE,
      createNodeHandler(sync, { authenticate: (request) => userOf(request.headers.cookie) }),
    );
    // Answers of the parser itself, for bodies it does not accept.
    app.use(((error, _request, response, _next) => {
      const { status = 500 } = error as { status?: number };
      response.status(status).json({ error: { code: 'parser' } });
    }) as express.ErrorRequestHandler);
    return listen(createServer(app));
  },
  Fastify: async (sync) => {
    const app = fastify();
    const plugin = createFastifyPlugin(sync, {
      authenticate: (request) => userOf(request.headers.cookie),
      webSocket: false,
    });
    await app.register(plugin, { prefix: BASE });
    open.push(() => app.close());
    return app.listen({ port: 0, host: '127.0.0.1' });
  },
  'Fastify without the plugin': async (sync) => {
    const app = fastify();
    const answer = createProtocolHandler(sync, {
      basePath: BASE,
      authenticate: (request: { headers: { cookie?: string | undefined } }) =>
        userOf(request.headers.cookie),
    });
    app.all(`${BASE}/*`, async (request, reply) => {
      const { status, headers, body } = await answer(
        {
          method: request.method,
          path: request.url,
          header: (name) => request.headers[name] as string | undefined,
          json: () => request.body,
        },
        request,
      );
      return reply.code(status).headers(headers).send(body);
    });
    open.push(() => app.close());
    return app.listen({ port: 0, host: '127.0.0.1' });
  },
  Hono: (sync) => {
    const app = new Hono();
    const handler = createFetchHandler(sync, {
      basePath: BASE,
      authenticate: (request) => userOf(request.headers.get('cookie')),
    });
    app.all(`${BASE}/*`, (c) => handler(c.req.raw));
    return new Promise((resolve) => {
      const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) =>
        resolve(`http://127.0.0.1:${port}`),
      ) as Server;
      open.push(() => {
        server.closeAllConnections();
        return new Promise((done) => server.close(done));
      });
    });
  },
};

const as = (name: string) => ({ Cookie: `user=${name}` });
const body = (sync: SynclithServer<User>, changes: object = {}) =>
  JSON.stringify({
    protocol: 1,
    context: sync.contextKey(ALICE),
    known: { countries: null },
    ...changes,
  });
const post = (url: string, content: string | Uint8Array<ArrayBuffer>, user = 'alice') =>
  fetch(`${url}${BASE}/sync`, {
    method: 'POST',
    headers: { ...as(user), 'Content-Type': 'application/json' },
    body: content,
  });
const get = (url: string, path: string, headers: Record<string, string> = as('alice')) =>
  fetch(`${url}${BASE}${path}`, { headers });
const codeOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code;

describe.each(Object.entries(FRAMEWORKS))('endpoints in %s', (framework, start) => {
  const hasOwnParser = framework.includes('NestJS') || framework === 'Fastify without the plugin';

  it('compare and deliver', async () => {
    const sync = setup();
    const url = await start(sync);
    const first = await post(url, body(sync));
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('content-type')).toMatch(/^application\/json/);
    const { changed } = (await first.json()) as { changed: Record<string, { version: string }> };
    expect(changed['countries']).toHaveProperty('data', [{ name: "Côte d'Ivoire" }]);
    const known = { countries: changed['countries']!.version };
    const second = await post(url, body(sync, { known }));
    expect(await second.json()).toMatchObject({ current: ['countries'], changed: {} });
  });

  it('refuse whoever is not signed in, or signed in as somebody else', async () => {
    const sync = setup();
    const url = await start(sync);
    for (const user of ['nobody', 'banned', 'empty', 'false']) {
      for (const response of [
        await post(url, body(sync), user),
        await get(url, '/manifest', as(user)),
        await get(url, '/datasets/countries', as(user)),
      ]) {
        expect(response.status).toBe(401);
        expect(await codeOf(response)).toBe('unauthenticated');
      }
    }
    const mismatch = await post(url, body(sync), 'bob');
    expect(mismatch.status).toBe(409);
    expect(await codeOf(mismatch)).toBe('context_mismatch');
  });

  it('refuse bodies that are malformed or too large', async () => {
    const sync = setup();
    const url = await start(sync);
    const invalid = new Uint8Array([...Buffer.from('{"known":"'), 0xff, 0x22, 0x7d]);
    for (const content of ['{', '[]', '"x"', '['.repeat(30_000), invalid]) {
      const response = await post(url, content);
      expect(response.status).toBe(400);
    }
    if (hasOwnParser) return;
    for (const size of [70_000, 5_000_000]) {
      const response = await post(url, ' '.repeat(size));
      expect(response.status).toBe(413);
      expect(await codeOf(response)).toBe('payload_too_large');
    }
    // The connection is fine afterwards.
    expect((await post(url, body(sync))).status).toBe(200);
  });

  it('list what the user may see', async () => {
    const sync = setup();
    const url = await start(sync);
    const response = await get(url, '/manifest?from=test');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      protocol: 1,
      context: sync.contextKey(ALICE),
      versions: await sync.versions(ALICE),
    });
  });

  it('offer single datasets with a validator', async () => {
    const sync = setup();
    const url = await start(sync);
    const response = await get(url, '/datasets/countries');
    expect(await response.json()).toEqual([{ name: "Côte d'Ivoire" }]);
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.get('vary')).toContain('Cookie, Authorization');
    const etag = response.headers.get('etag')!;
    expect(etag).toBe(`"${(await sync.versions(ALICE))['countries']}"`);
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, `W/"other" , W/${etag}`, '*']) {
      const cached = await get(url, '/datasets/countries', {
        ...as('alice'),
        'If-None-Match': header,
      });
      expect(cached.status, header).toBe(304);
      expect(await cached.text()).toBe('');
    }
    for (const header of ['"other"', etag.slice(1, -1), `W/"${etag}"`]) {
      const fresh = await get(url, '/datasets/countries', {
        ...as('alice'),
        'If-None-Match': header,
      });
      expect(fresh.status, header).toBe(200);
    }
    void sync.bump('countries');
    const changed = await get(url, '/datasets/countries', {
      ...as('alice'),
      'If-None-Match': etag,
    });
    expect(changed.status).toBe(200);
  });

  it('do not say whether a dataset is forbidden or does not exist', async () => {
    const url = await start(setup());
    for (const name of ['payroll', 'does-not-exist', '__proto__', 'constructor']) {
      for (const headers of [as('bob'), { ...as('bob'), 'If-None-Match': '*' }]) {
        const response = await get(url, `/datasets/${name}`, headers);
        expect(response.status, name).toBe(404);
        expect(await codeOf(response)).toBe('unavailable');
      }
    }
  });

  it('answer unexpected errors without details, and report them', async () => {
    const onError = vi.fn();
    const url = await start(build({ onError }));
    const response = await get(url, '/manifest', as('broken'));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: 'internal_error', message: 'Internal server error.' },
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'the session store is down' }),
      'a request failed',
    );
  });

  it('find datasets whose names have to be encoded', async () => {
    const url = await start(setup().dataset('100%', () => 'percent'));
    expect(await (await get(url, '/datasets/a%2Fb')).json()).toBe('slash');
    expect(await (await get(url, '/datasets/100%25')).json()).toBe('percent');
    expect((await get(url, '/datasets/a%2')).status).toBeGreaterThanOrEqual(400);
  });

  it('know no other addresses and methods', async () => {
    const url = await start(setup());
    for (const path of ['/', '/sync/now', '/datasets', '/datasets/']) {
      expect((await get(url, path)).status, path).toBe(404);
    }
    const wrong = await get(url, '/sync');
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('POST');
    const head = await fetch(`${url}${BASE}/manifest`, { method: 'HEAD', headers: as('alice') });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });
});

it('a body in many tiny pieces does not take more memory than it has to', () => {
  const merge = vi.spyOn(Buffer, 'concat');
  const pieces = new Body(undefined);
  const text = JSON.stringify('x'.repeat(5000));
  for (const letter of text) pieces.add(Buffer.from(letter));
  expect(merge.mock.calls.length).toBeGreaterThan(10);
  merge.mockRestore();
  expect(pieces.parse()).toBe('x'.repeat(5000));
});

describe('the Node.js handler', () => {
  it('keeps what others vary by', async () => {
    const app = express();
    app.use((_request, response, next) => {
      response.setHeader('Vary', 'Origin');
      next();
    });
    app.use(BASE, createNodeHandler(setup(), { authenticate }));
    const response = await get(await listen(createServer(app)), '/datasets/countries');
    expect(response.headers.get('vary')).toBe('Origin, Cookie, Authorization');
  });

  it('reads a body that others have paused or turned into text', async () => {
    const sync = setup();
    const app = express();
    app.use((request, _response, next) => {
      request.setEncoding('utf8').pause();
      setTimeout(next, 5);
    });
    app.use(BASE, createNodeHandler(sync, { authenticate }));
    expect((await post(await listen(createServer(app)), body(sync))).status).toBe(200);
  });

  it('joins a header that has arrived several times', async () => {
    const sync = setup();
    const url = new URL(await listen(createServer(createNodeHandler(sync, { authenticate }))));
    const etag = `"${(await sync.versions(ALICE))['countries']}"`;
    const request = httpRequest({
      port: url.port,
      path: '/datasets/countries',
      headers: { ...as('alice'), 'If-None-Match': ['"other"', etag] },
    }).end();
    const [response] = (await once(request, 'response')) as [IncomingMessage];
    response.resume();
    expect(response.statusCode).toBe(304);
  });

  const authenticate = (request: { headers: { cookie?: string | undefined } }) =>
    userOf(request.headers.cookie);

  it('passes on what is somewhere else', async () => {
    const app = express();
    app.use(createNodeHandler(setup(), { basePath: BASE, authenticate }));
    app.get('/api/synclithic', (_request, response) => void response.send('mine'));
    const url = await listen(createServer(app));
    expect(await (await fetch(`${url}/api/synclithic`)).text()).toBe('mine');
  });

  it('is only there where it is mounted', async () => {
    const url = await listen(
      createServer(createNodeHandler(setup(), { basePath: BASE, authenticate })),
    );
    for (const path of ['/manifest', '/datasets/countries', '/api/synclithic/manifest', BASE]) {
      expect((await fetch(`${url}${path}`, { headers: as('alice') })).status, path).toBe(404);
    }
    expect((await get(url, '/manifest')).status).toBe(200);
  });

  it('explains when somebody else has read the body', async () => {
    const sync = setup();
    const app = express();
    app.use((request, _response, next) => void request.on('data', () => undefined).on('end', next));
    app.use(BASE, createNodeHandler(sync, { authenticate }));
    const response = await post(await listen(createServer(app)), body(sync));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('read by somebody else');
  });

  it('answers a request without a body, also behind a parser', async () => {
    for (const middleware of [[], [express.json()]]) {
      const app = express();
      app.use(...middleware, createNodeHandler(setup(), { basePath: BASE, authenticate }));
      const response = await post(await listen(createServer(app)), '');
      expect(response.status).toBe(400);
    }
  });

  it('understands bodies that another parser has left as text or bytes', async () => {
    const sync = setup();
    for (const parser of [express.text({ type: '*/*' }), express.raw({ type: '*/*' })]) {
      const app = express();
      app.use(parser, createNodeHandler(sync, { basePath: BASE, authenticate }));
      expect((await post(await listen(createServer(app)), body(sync))).status).toBe(200);
    }
  });

  it('is not disturbed by clients that go away while sending', async () => {
    const onError = vi.fn();
    const url = await listen(
      createServer(createNodeHandler(build({ onError }), { basePath: BASE, authenticate })),
    );
    const { port, hostname } = new URL(url);
    const socket = connect(Number(port), hostname);
    socket.write(
      `POST ${BASE}/sync HTTP/1.1\r\nHost: x\r\nCookie: user=alice\r\nContent-Length: 100\r\n\r\n{`,
    );
    await wait(30);
    socket.destroy();
    await wait(30);
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves an answer alone that somebody else has begun', async () => {
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => rejections.push(error);
    process.on('unhandledRejection', onRejection);
    const handler = createNodeHandler(setup(), { basePath: BASE, authenticate });
    const url = await listen(
      createServer((request, response) => {
        // As a middleware does that limits the time for a request.
        response.writeHead(503).write('too late');
        handler(request, response);
        setTimeout(() => response.end(), 30);
      }),
    );
    const response = await get(url, '/manifest');
    expect([response.status, await response.text()]).toEqual([503, 'too late']);
    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
  });

  it('answers a request without credentials before the body has arrived', async () => {
    const url = await listen(
      createServer(createNodeHandler(setup(), { basePath: BASE, authenticate })),
    );
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest(`${url}${BASE}/sync`, { method: 'POST' }, (response) => {
        resolve(response.statusCode);
        request.destroy();
      });
      request.on('error', reject);
      request.write('{');
    });
    expect(status).toBe(401);
  });

  it('turns refused operations into what clients understand', async () => {
    const sync = setup();
    const app = express();
    app.use(express.json());
    app.post('/invoices', async (request, response) => {
      await sync.requireCurrent(ALICE, request.body.versions, { datasets: ['countries'] });
      response.json({ ok: true });
    });
    app.use(((error, _request, response, next) => {
      if (error instanceof StaleReferenceError) response.status(error.status).json(error.toJSON());
      else next(error);
    }) as express.ErrorRequestHandler);
    const url = await listen(createServer(app));
    const order = (versions: unknown) =>
      fetch(`${url}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ versions }),
      });
    const versions = await sync.versions(ALICE);
    expect((await order(versions)).status).toBe(200);
    void sync.bump('countries');
    const refused = await order(versions);
    expect(refused.status).toBe(409);
    const { countries } = await sync.versions(ALICE);
    expect(await refused.json()).toMatchObject({
      error: { code: 'stale_reference', datasets: { countries } },
    });
  });
});

it('the fetch handler is not disturbed by clients that go away while sending', async () => {
  const onError = vi.fn();
  const handler = createFetchHandler(build({ onError }), {
    basePath: BASE,
    authenticate: () => ALICE,
  });
  const body = new ReadableStream({
    start: (controller) => controller.enqueue(new TextEncoder().encode('{')),
    pull: (controller) => controller.error(new Error('aborted')),
  });
  const init = { method: 'POST', body, duplex: 'half' } as RequestInit;
  expect((await handler(new Request(`http://x${BASE}/sync`, init))).status).toBe(400);
  expect(onError).not.toHaveBeenCalled();
});

it('the fetch handler passes on what the framework knows', async () => {
  const sync = setup();
  const handler = createFetchHandler(sync, {
    basePath: BASE,
    authenticate: (_request, context: { user: User }) => context.user,
  });
  const request = new Request(`http://x${BASE}/manifest`);
  expect((await handler(request, { user: BOB })).status).toBe(200);
  const used = new Request(`http://x${BASE}/sync`, { method: 'POST', body: '{}' });
  await used.text();
  expect((await handler(used, { user: BOB })).status).toBe(400);
});
