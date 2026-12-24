import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type { WebSocketLike, WebSocketOptions } from './accepted.js';
import { serveWebSocket } from './accepted.js';
import type { SynclithServer } from './core.js';
import { createProtocolHandler, headerOf, readJson } from './http.js';
import type { Awaitable } from './store.js';

export interface FastifyPluginOptions<P> extends Omit<WebSocketOptions<P>, 'authenticate'> {
  /**
   * Returns who sent a request or opened a WebSocket. Hooks and decorators of the application
   * have done their work by then, so cookies are parsed, for example. `token` comes from the
   * first message on a WebSocket, for applications that authenticate with headers: browsers
   * cannot set them there.
   *
   * It is called again and again while a WebSocket is open, with the request that opened it.
   * Look the user up each time. What a hook has once stored in the request never changes, and
   * neither would the answer: someone who has signed out would stay connected.
   */
  authenticate: (
    request: FastifyRequest,
    token: string | undefined,
  ) => Awaitable<P | null | undefined>;
  /**
   * Whether to accept WebSockets, which needs `@fastify/websocket`. Without them, set
   * `channel: false` in the client. Default: true.
   */
  webSocket?: boolean;
}

/**
 * All endpoints as a plugin for Fastify. The prefix says where they are.
 *
 * ```ts
 * await app.register(websocket); // from @fastify/websocket
 * await app.register(createFastifyPlugin(sync, { authenticate }), { prefix: '/api/synclith' });
 * ```
 */
export function createFastifyPlugin<P>(
  sync: SynclithServer<P>,
  options: FastifyPluginOptions<P>,
): FastifyPluginAsync {
  const { authenticate, webSocket = true, ...socketOptions } = options;
  const answer = createProtocolHandler(sync, {
    authenticate: (request: FastifyRequest) => authenticate(request, undefined),
  });

  return async (app) => {
    // Fastify would read bodies before anybody has signed in, and refuse them in its own words.
    // Other routes keep their parsers.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (_request, payload, done) => {
      // It may fail while nobody is reading yet, which would end the process.
      payload.on('error', () => undefined);
      done(null, payload);
    });

    // The prefix may have parameters, so it is not what the path begins with.
    const depth = app.prefix.split('/').filter(Boolean).length;
    const handle = async (request: FastifyRequest, reply: FastifyReply) => {
      const [full] = request.url.split('?') as [string];
      const below = full.split('/').slice(depth + 1);
      const { status, headers, body } = await answer(
        {
          method: request.method,
          path: `/${below.join('/')}`,
          header: (name) => headerOf(request.headers, name),
          json: () => bodyOf(request),
        },
        request,
      );
      return reply.code(status).headers(headers).send(body);
    };
    app.all('/*', handle);

    if (!webSocket) return;
    if (!app.hasDecorator('websocketServer')) {
      throw new Error(
        'Synclith needs "@fastify/websocket", registered before its own plugin. ' +
          'To do without WebSockets, pass "webSocket: false".',
      );
    }
    const accept = (socket: WebSocketLike, request: FastifyRequest) =>
      serveWebSocket(sync, socket, request.raw, {
        ...socketOptions,
        authenticate: (_request, token) => authenticate(request, token),
      });
    // For everything but WebSockets, there is nothing at this address. `wsHandler` is declared by
    // `@fastify/websocket`, which not everybody has.
    const route = { method: 'GET', url: '/events', handler: handle, wsHandler: accept };
    app.route(route);
  };
}

function bodyOf(request: FastifyRequest): unknown {
  // Nothing was sent, so no parser was asked.
  const stream = (request.body ?? request.raw) as Readable;
  return readJson(stream, request.headers['content-length']);
}
