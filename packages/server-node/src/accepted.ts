import type { IncomingMessage } from 'node:http';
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
 * Speaks the protocol on a socket that has been accepted already, for example by a
 * `WebSocketServer` of your own.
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

/** How long clients have to say goodbye when the server shuts down. */
const GOODBYE_MS = 2000;

/** A client without network says nothing, and would keep the server from ending. */
export function terminateSoon(sockets: Iterable<Pick<WebSocketLike, 'terminate'>>): void {
  setTimeout(() => {
    for (const socket of sockets) socket.terminate();
  }, GOODBYE_MS).unref();
}
