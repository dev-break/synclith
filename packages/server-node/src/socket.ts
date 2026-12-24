import type { SynclithServer } from './core.js';
import { isRecord } from './core.js';
import { ProtocolError } from './errors.js';
import type { Connection } from './hub.js';
import { identified } from './http.js';
import type { Awaitable } from './store.js';
import { timerMs } from './time.js';

export const MAX_HELLO_CHARS = 16 * 1024;

/** Close codes of the protocol. RFC 6455 leaves 4000 to 4999 to applications. */
export const CLOSE_CODES = {
  badRequest: 4400,
  unauthenticated: 4401,
  forbiddenOrigin: 4403,
  contextMismatch: 4409,
  /** Defined by RFC 6455: the server could not do its part. Clients try again. */
  failed: 1011,
} as const;

/** What the protocol needs from a WebSocket, whatever library it comes from. */
export interface SocketTransport {
  /** Sends one text message. Return a promise to have slow clients noticed. */
  send(text: string): Awaitable<unknown>;
  close(code: number, reason: string): void;
}

export interface SocketOptions<P> {
  /**
   * Returns who is connecting. Called after the first message, with the token from it if there
   * is one, and again whenever the credentials have to be checked.
   */
  authenticate: (token: string | undefined) => Awaitable<P | null | undefined>;
  /** The `Origin` header. Browsers always send it. */
  origin: string | null | undefined;
  /** The `Host` header. */
  host: string | null | undefined;
  /**
   * Origins that may connect. Default: only the one the application is served from. Browsers do
   * not apply CORS to WebSockets, so without this check any website could connect with the
   * cookies of your user.
   */
  allowedOrigins?: string | readonly string[];
  /** How long to wait for the first message. Default: 10 seconds. */
  helloTimeoutMs?: number;
}

/** Tell it what happens on the socket. */
export interface SocketSession {
  /** A message has arrived. Anything but text is refused. */
  receive(data: unknown): void;
  /** The client is gone. */
  end(): void;
}

/**
 * The WebSocket part of the protocol, independent of any library. `serveWebSocket` from
 * `@synclith/server/ws` connects it to sockets of `ws`. Use it directly for everything else, for
 * example the callbacks of Hono:
 *
 * ```ts
 * app.get('/api/synclith/events', upgradeWebSocket((c) => {
 *   let session: SocketSession;
 *   return {
 *     onOpen: (_event, socket) => {
 *       session = openSocketSession(sync, socket, {
 *         origin: c.req.header('origin'),
 *         host: c.req.header('host'),
 *         authenticate: () => userFromCookie(c.req.header('cookie')),
 *       });
 *     },
 *     onMessage: (event) => session.receive(event.data),
 *     onClose: () => session.end(),
 *   };
 * }));
 * ```
 */
export function openSocketSession<P>(
  sync: SynclithServer<P>,
  transport: SocketTransport,
  options: SocketOptions<P>,
): SocketSession {
  let connection: Connection<P> | null = null;
  let greeted = false;
  let ended = false;

  const end = () => {
    ended = true;
    clearTimeout(timer);
    connection?.close();
  };
  const close = (code: number, reason: string) => {
    if (ended) return;
    end();
    transport.close(code, shortened(reason));
  };
  const timer = setTimeout(
    () => close(CLOSE_CODES.badRequest, 'Expected a hello message'),
    timerMs(options.helloTimeoutMs ?? 10_000),
  );

  const greet = async (data: unknown) => {
    const hello = parseHello(data);
    const authenticate = () => identified(() => options.authenticate(hello.token));
    const principal = await authenticate();
    if (ended) return;
    if (principal === null) {
      sync.metrics.record('unauthenticated_connections');
      return close(CLOSE_CODES.unauthenticated, 'Sign in first');
    }
    sync.checkClient(principal, hello);
    connection = sync.connect(principal, (message) => transport.send(JSON.stringify(message)), {
      reauthenticate: authenticate,
    });
    const reason = await connection.closed;
    if (reason === 'revoked') close(CLOSE_CODES.unauthenticated, 'Session ended');
    // Also if the application has closed the connection. The client would wait for messages that
    // never come. If the client is gone, this does nothing.
    else close(CLOSE_CODES.failed, 'Delivery ended');
  };

  if (!isOriginAllowed(options)) {
    sync.metrics.record('rejected_origins');
    close(CLOSE_CODES.forbiddenOrigin, 'Origin not allowed');
  }
  return {
    receive(data) {
      // Clients have nothing to say after the hello.
      if (greeted || ended) return;
      greeted = true;
      clearTimeout(timer);
      greet(data).catch((error: unknown) => {
        if (error instanceof ProtocolError) {
          const isMismatch = error.code === 'context_mismatch';
          close(isMismatch ? CLOSE_CODES.contextMismatch : CLOSE_CODES.badRequest, error.message);
          return;
        }
        sync.report(error, 'a WebSocket could not be accepted');
        close(CLOSE_CODES.failed, 'Internal error');
      });
    },
    end,
  };
}

/** A close frame has room for 123 bytes. */
const shortened = (reason: string) => Buffer.from(reason).subarray(0, 120).toString();

interface Hello extends Record<string, unknown> {
  readonly token: string | undefined;
}

function parseHello(data: unknown): Hello {
  const problem = new ProtocolError('bad_request', 'Expected a hello message');
  if (typeof data !== 'string' || data.length > MAX_HELLO_CHARS) throw problem;
  let hello: unknown;
  try {
    hello = JSON.parse(data);
  } catch {
    throw problem;
  }
  if (!isRecord(hello) || hello['type'] !== 'hello') throw problem;
  const token = hello['token'] ?? undefined;
  // It goes to the application's own code, which expects text or nothing.
  if (token !== undefined && typeof token !== 'string') throw problem;
  return { ...hello, token };
}

function isOriginAllowed({
  origin,
  host,
  allowedOrigins,
}: Pick<SocketOptions<unknown>, 'origin' | 'host' | 'allowedOrigins'>): boolean {
  // Not a browser, so there are no cookies that somebody else could abuse.
  if (origin === undefined || origin === null) return true;
  if (allowedOrigins !== undefined) {
    // Not `allowedOrigins.includes(origin)` for both: text includes all of its parts, and
    // "https://app.example.co" is a part of "https://app.example.com".
    return typeof allowedOrigins === 'string'
      ? allowedOrigins === origin
      : allowedOrigins.includes(origin);
  }
  // An opaque origin is "null". It has no host, and must not match a request without one.
  const own = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)$/i.exec(origin)?.[1];
  return own !== undefined && own.toLowerCase() === host?.toLowerCase();
}
