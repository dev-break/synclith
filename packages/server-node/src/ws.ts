import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { SynclithServer } from './core.js';
import type { SocketOptions } from './socket.js';
import { openSocketSession } from './socket.js';
import type { Awaitable } from './store.js';
import { timerMs } from './time.js';

/** A socket of the package `ws`, or of anything that looks like it. */
export interface WebSocketLike {
  readonly bufferedAmount: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as `ws` declares it
  on(event: string, listener: (...args: any[]) => void): unknown;
  send(data: string, callback: (error?: Error | null) => void): void;
  close(code: number, reason: string): void;
  ping(): void;
  terminate(): void;
}

export interface WebSocketOptions<P> extends Pick<
  SocketOptions<P>,
  'allowedOrigins' | 'helloTimeoutMs'
> {
  /**
   * Returns who is connecting. It gets the request that opened the socket, and the token from
   * the first message, for applications that authenticate with headers: browsers cannot set
   * them on WebSockets. Middleware of a framework has not seen this request.
   */
  authenticate: (
    request: IncomingMessage,
    token: string | undefined,
  ) => Awaitable<P | null | undefined>;
  /** Clients that do not answer for this long are disconnected. Default: 30 seconds. */
  pingIntervalMs?: number;
}

/**
 * Speaks the protocol on a socket that has been accepted already, for example by
 * `@fastify/websocket` or by a `WebSocketServer` of your own.
 */
export function serveWebSocket<P>(
  sync: SynclithServer<P>,
  socket: WebSocketLike,
  request: IncomingMessage,
  options: WebSocketOptions<P>,
): void {
  const session = openSocketSession(
    sync,
    {
      send: (text) =>
        new Promise<void>((resolve, reject) => {
          socket.send(text, (error) => (error ? reject(error) : resolve()));
        }),
      close: (code, reason) => socket.close(code, reason),
    },
    {
      ...options,
      authenticate: (token) => options.authenticate(request, token),
      origin: request.headers.origin,
      host: request.headers.host,
    },
  );
  // A client that has lost its network says nothing, and the connection looks open for a long
  // time. Browsers answer pings by themselves.
  let isAlive = true;
  const end = () => {
    clearInterval(heartbeat);
    session.end();
  };
  const heartbeat = setInterval(
    () => {
      if (!isAlive) {
        // Not left to "close", which has come and gone if the socket was closed from the start.
        end();
        return socket.terminate();
      }
      isAlive = false;
      socket.ping();
    },
    timerMs(options.pingIntervalMs ?? 30_000),
  );
  heartbeat.unref();
  socket.on('pong', () => (isAlive = true));
  socket.on('message', (data: unknown, isBinary: boolean) => {
    isAlive = true;
    session.receive(isBinary ? null : String(data));
  });
  // Reported by "close" as well. Without a listener, it would end the process.
  socket.on('error', () => undefined);
  socket.on('close', end);
}

export interface AttachOptions<P> extends WebSocketOptions<P> {
  /** Where the endpoints are mounted, for example `/api/synclith`. Sockets are at `/events` below. */
  basePath: string;
}

type HttpServer = Pick<Server, 'on' | 'off' | 'listenerCount'>;
type Accept = (request: IncomingMessage, stream: Duplex, head: Buffer) => void;

/** One listener for each server, however many times something is attached to it. */
const attached = new WeakMap<HttpServer, Map<string, Accept>>();

const REFUSAL = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/** How long clients have to say goodbye when the server shuts down. */
const GOODBYE_MS = 2000;

/**
 * Accepts WebSockets at `<basePath>/events` of a server of `node:http`. This is also what
 * `app.listen()` of Express returns and `app.getHttpServer()` of NestJS.
 *
 * Returns a function that disconnects everybody and stops accepting, for a graceful shutdown.
 */
export function attachWebSocket<P>(
  server: HttpServer,
  sync: SynclithServer<P>,
  options: AttachOptions<P>,
): () => void {
  const path = `${options.basePath.replace(/\/$/, '')}/events`;
  const paths = attached.get(server) ?? listen(server);
  if (paths.has(path)) throw new Error(`Something is attached at "${path}" already`);
  // Nothing but a short greeting is expected from clients.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  paths.set(path, (request, stream, head) =>
    sockets.handleUpgrade(request, stream, head, (socket) =>
      serveWebSocket(sync, socket, request, options),
    ),
  );

  return () => {
    if (!paths.delete(path)) return;
    if (paths.size === 0) stopListening(server);
    // 1001: going away. Clients connect again, to the next process.
    for (const socket of sockets.clients) socket.close(1001, 'Server is shutting down');
    sockets.close();
    setTimeout(() => {
      for (const socket of sockets.clients) socket.terminate();
    }, GOODBYE_MS).unref();
  };
}

const listeners = new WeakMap<HttpServer, Accept>();

function listen(server: HttpServer): Map<string, Accept> {
  const paths = new Map<string, Accept>();
  const onUpgrade: Accept = (request, stream, head) => {
    // Node.js has removed its own listener. Without another one, a client that breaks the
    // connection off right now would end the process.
    stream.on('error', () => stream.destroy());
    const [path] = (request.url ?? '/').split('?') as [string];
    const accept = paths.get(path);
    if (accept) return accept(request, stream, head);
    // Somebody else may be waiting for it, for example the development server of Vite.
    if (server.listenerCount('upgrade') > 1) return;
    // The time limits of the server do not apply any more. Clients that keep their half of the
    // connection open must not be able to collect them.
    stream.end(REFUSAL, () => stream.destroy());
  };
  attached.set(server, paths);
  listeners.set(server, onUpgrade);
  server.on('upgrade', onUpgrade);
  return paths;
}

function stopListening(server: HttpServer): void {
  server.off('upgrade', listeners.get(server)!);
  listeners.delete(server);
  attached.delete(server);
}
