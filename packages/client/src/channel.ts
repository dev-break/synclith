import { SynclithError } from './errors.js';
import { PROTOCOL_VERSION, isRecord } from './transport.js';

export type ServerMessage =
  /** Sent once after connecting, with every version visible to the user. */
  | { readonly type: 'ready'; readonly versions: VersionMap; readonly heartbeat?: number }
  /** Same content, sent when permissions or the set of datasets changed. */
  | { readonly type: 'manifest'; readonly versions: VersionMap }
  | { readonly type: 'changed'; readonly versions: VersionMap }
  | { readonly type: 'ping' };

type VersionMap = Readonly<Record<string, string>>;

export interface ChannelEvents {
  /** The context the connection is opened for. */
  readonly context: string;
  connecting(): void;
  /** Versions in the next `ready` message are read by the server after this moment. */
  greeting?(): void;
  message(message: ServerMessage): void;
  /** The connection is gone. `retryInMs` is `null` when it will not be retried. */
  down(retryInMs: number | null, error?: SynclithError): void;
}

export interface OpenChannel {
  /** Reconnect without waiting for the backoff, and replace a connection that went silent. */
  wake(): void;
  close(): void;
}

/** A source of notifications. It never has to be reliable. */
export type Channel = (events: ChannelEvents) => OpenChannel;

export interface WebSocketChannelOptions {
  /** `ws(s)://` or `http(s)://` address, or a path relative to the page. */
  url: string;
  /** Token for servers that cannot authenticate by cookie. Requested for every connection. */
  token?: () => string | Promise<string>;
  /** Backoff bounds. Default: 500 ms to 30 s, with full jitter. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Defaults to the global `WebSocket`. */
  create?: (url: string) => WebSocket;
}

const CLOSE_CODES: Readonly<Record<number, SynclithError>> = {
  4400: new SynclithError('protocol', 'The server rejected the WebSocket handshake'),
  4401: new SynclithError('unauthorized', 'The session has ended'),
  4403: new SynclithError('protocol', 'The server does not accept WebSockets from this origin'),
  4409: new SynclithError('context_mismatch', 'Another user is signed in'),
};

export function webSocketChannel(options: WebSocketChannelOptions): Channel {
  const minDelay = options.minDelayMs ?? 500;
  const maxDelay = options.maxDelayMs ?? 30_000;
  const create = options.create ?? ((url: string) => new WebSocket(url));

  return (events) => {
    let socket: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    /** When the server accepted the current connection. 0 if it has not. */
    let acceptedAt = 0;
    let lastMessageAt = 0;
    let silenceLimit = 60_000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;

    const connect = async (): Promise<void> => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      events.connecting();
      let current: WebSocket;
      let token: string | undefined;
      let accepted = false;
      try {
        token = await withTimeout(options.token?.());
        if (closed || socket) return;
        current = create(absoluteUrl(options.url));
      } catch (error) {
        lost(new SynclithError('network', 'Opening the WebSocket failed', { cause: error }));
        return;
      }
      socket = current;
      lastMessageAt = Date.now();
      startWatchdog();
      current.onopen = () => {
        const { context } = events;
        events.greeting?.();
        current.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, context, token }));
      };
      current.onmessage = (event) => {
        if (current !== socket) return;
        lastMessageAt = Date.now();
        const message = parseServerMessage(event.data);
        if (!message) return;
        if (message.type === 'ready') {
          accepted = true;
          acceptedAt = Date.now();
          // Two missed heartbeats and some slack: the connection is dead even if nobody
          // told us, which is common after sleep or a network switch.
          silenceLimit = (message.heartbeat ?? 20) * 2500;
          startWatchdog();
        }
        events.message(message);
      };
      current.onclose = (event) => {
        if (current !== socket) return;
        socket = null;
        // An accepted connection that is closed as unauthorized has outlived its token. A new
        // connection gets a new one. Only a refused handshake means that access is over.
        const expired = accepted && event.code === 4401;
        lost(expired ? undefined : CLOSE_CODES[event.code]);
      };
    };

    const lost = (error?: SynclithError): void => {
      clearInterval(watchdog);
      // A connection that held starts over with short delays. One that is accepted and dropped
      // right away does not: every client would return several times a second, and the server
      // would authenticate it and read all versions each time.
      if (acceptedAt > 0 && Date.now() - acceptedAt >= maxDelay) attempt = 0;
      acceptedAt = 0;
      if (closed) return;
      // A refusal would only be repeated. Polling keeps the data fresh in the meantime.
      if (error && error.code !== 'network') {
        closed = true;
        events.down(null, error);
        return;
      }
      const ceiling = Math.min(maxDelay, minDelay * 2 ** attempt);
      attempt += 1;
      // Full jitter spreads out the clients of a server that has just restarted.
      const delay = minDelay / 2 + Math.random() * ceiling;
      events.down(delay, error);
      // A listener may have ended the session, and with it this channel.
      if (closed) return;
      retryTimer = setTimeout(() => void connect(), delay);
    };

    const abandon = (): void => {
      const current = socket;
      socket = null;
      current?.close();
    };

    const checkSilence = (): void => {
      if (socket && Date.now() - lastMessageAt > silenceLimit) {
        abandon();
        lost(new SynclithError('network', 'The WebSocket went silent'));
      }
    };

    const startWatchdog = (): void => {
      clearInterval(watchdog);
      watchdog = setInterval(checkSilence, Math.max(50, silenceLimit / 4));
    };

    void connect();
    return {
      wake() {
        checkSilence();
        if (!closed && retryTimer !== undefined) void connect();
      },
      close() {
        closed = true;
        clearTimeout(retryTimer);
        clearInterval(watchdog);
        abandon();
      },
    };
  };
}

export interface ExternalChannel {
  /** Pass this as the `channel` option. */
  readonly channel: Channel;
  /** Call it with every Synclith message that arrives on your connection. */
  push(message: unknown): void;
  /** Call it when your connection is lost. */
  down(): void;
}

/**
 * Feeds notifications from a WebSocket the application already has, so that no second
 * connection is needed. The server attaches to it with `sync.connect(user, send)`.
 */
export function externalChannel(): ExternalChannel {
  let events: ChannelEvents | null = null;
  /** Versions reported so far. The connection may be older than the active context. */
  let known: VersionMap | null = null;
  return {
    channel(target) {
      events = target;
      target.connecting();
      queueMicrotask(() => {
        if (events === target && known) target.message({ type: 'ready', versions: known });
      });
      return {
        wake() {},
        close() {
          if (events === target) events = null;
        },
      };
    },
    push(message) {
      const parsed = parseServerMessage(message);
      if (!parsed) return;
      if (parsed.type === 'ready' || parsed.type === 'manifest') known = parsed.versions;
      else if (parsed.type === 'changed' && known) known = { ...known, ...parsed.versions };
      events?.message(parsed);
    },
    down() {
      known = null;
      events?.down(null);
    },
  };
}

const TOKEN_TIMEOUT_MS = 15_000;

/** A callback of the application that never settles must not stop reconnecting for good. */
function withTimeout<T>(value: T | Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('token() did not answer')), TOKEN_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve(value), timeout]).finally(() => clearTimeout(timer));
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  let message = raw;
  if (typeof raw === 'string') {
    try {
      message = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(message)) return null;
  if (message['type'] === 'ping') return { type: 'ping' };
  const { type, versions, heartbeat } = message;
  if (type !== 'ready' && type !== 'manifest' && type !== 'changed') return null;
  if (!isRecord(versions) || !Object.values(versions).every((v) => typeof v === 'string')) {
    return null;
  }
  return {
    type,
    versions: versions as Record<string, string>,
    ...(typeof heartbeat === 'number' && heartbeat > 0 ? { heartbeat } : {}),
  };
}

function absoluteUrl(url: string): string {
  const base = typeof location === 'undefined' ? undefined : location.href;
  const absolute = new URL(url, base);
  absolute.protocol = absolute.protocol.replace(/^http/, 'ws');
  return absolute.href;
}
