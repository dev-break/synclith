import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AsyncResource } from 'node:async_hooks';
import type { WebSocketLike, WebSocketOptions } from './accepted.js';
import { serveWebSocket, terminateSoon } from './accepted.js';
import type { SynclithServer } from './core.js';
import { createProtocolHandler, headerOf, keepVary, readJson } from './http.js';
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
 * // From @fastify/websocket, which accepts messages of 100 MB if nobody tells it otherwise.
 * await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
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
    // The parsers of the application may have other limits, and would refuse a body in their own
    // words. They stay as they are for all other routes.
    const refused = new WeakMap<FastifyRequest, unknown>();
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (request, payload, done) => {
      readJson(payload, request.headers['content-length']).then(
        (body) => done(null, body),
        (error: unknown) => {
          // Whoever is not signed in learns that first. Until then, hooks find an empty body.
          refused.set(request, error);
          const { raw } = request;
          if (payload !== raw) {
            // A hook unpacks it. Nobody needs the rest, which may be a thousand times larger.
            raw.unpipe();
            payload.destroy();
            raw.resume();
          }
          done(null, {});
        },
      );
    });

    // The prefix may have parameters, so it is not what the path begins with. Empty segments are
    // ignored, whether the router does the same or not.
    const segmentsOf = (path: string) => path.split('/').filter(Boolean);
    const depth = segmentsOf(app.prefix).length;
    const handle = async (request: FastifyRequest, reply: FastifyReply) => {
      // Proxies may send the full address. The router has understood it.
      const [full] = request.url.replace(/^https?:\/\/[^/]*/i, '').split('?') as [string];
      const { status, headers, body } = await answer(
        {
          method: request.method,
          path: `/${segmentsOf(full).slice(depth).join('/')}`,
          header: (name) => headerOf(request.headers, name),
          json: () => {
            if (refused.has(request)) throw refused.get(request);
            return request.body;
          },
        },
        request,
      );
      return (
        reply
          .code(status)
          .headers(keepVary(headers, reply.getHeader('Vary')))
          // Fastify would write `null` as JSON.
          .send(body ?? undefined)
      );
    };
    app.all('/*', handle);

    if (!webSocket) return;
    if (!app.hasDecorator('websocketServer')) {
      throw new Error(
        'Synclith needs "@fastify/websocket", registered before its own plugin. ' +
          'To do without WebSockets, pass "webSocket: false".',
      );
    }
    const sockets = new Set<WebSocketLike>();
    const accept = (socket: WebSocketLike, request: FastifyRequest) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      serveWebSocket(sync, socket, request.raw, {
        ...socketOptions,
        // In the context of the request, for hooks that keep something in an AsyncLocalStorage.
        authenticate: AsyncResource.bind((_request: unknown, token: string | undefined) =>
          authenticate(request, token),
        ),
      });
    };
    // For everything but WebSockets, there is nothing at this address. `wsHandler` is declared by
    // `@fastify/websocket`, which not everybody has.
    const route = { method: 'GET', url: '/events', handler: handle, wsHandler: accept };
    app.route(route);
    // `@fastify/websocket` says goodbye, but waits half a minute for an answer.
    app.addHook('preClose', (done) => {
      terminateSoon(sockets);
      done();
    });
  };
}
