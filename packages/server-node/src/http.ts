import type { IncomingHttpHeaders } from 'node:http';
import type { Readable } from 'node:stream';
import type { SynclithServer } from './core.js';
import { PROTOCOL_VERSION } from './core.js';
import { ProtocolError } from './errors.js';
import { isNobody } from './hub.js';
import type { Awaitable } from './store.js';

export const MAX_BODY_BYTES = 64 * 1024;
const MAX_CHUNKS = 256;

/** What the endpoints need from a request, whatever framework it comes from. */
export interface ProtocolRequest {
  readonly method: string;
  /** Path as it was sent, still encoded. What comes after `?` is ignored. */
  readonly path: string;
  header(name: string): string | null | undefined;
  /** The parsed body. Only asked for when it is needed, after authentication. */
  json(): Awaitable<unknown>;
}

export interface ProtocolResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

/**
 * Turns a request into the application's principal. Nothing, `false`, an empty text, or an error
 * with the status 401 or 403 mean that nobody is signed in.
 */
export type Authenticate<P, R> = (request: R) => Awaitable<P | null | undefined>;

export interface ProtocolHandlerOptions<P, R> {
  authenticate: Authenticate<P, R>;
  /**
   * Where the endpoints are mounted, for example `/api/synclith`. Leave it out if the framework
   * removes that part from the path.
   */
  basePath?: string;
}

/**
 * The HTTP part of the protocol, independent of any framework. `R` is the framework's own
 * request, which is passed on to `authenticate`.
 *
 * `createNodeHandler`, `createFetchHandler` and `createFastifyPlugin` are built on it. Use it
 * directly to connect a framework that none of them fits:
 *
 * ```ts
 * const answer = createProtocolHandler(sync, {
 *   basePath: '/api/synclith',
 *   authenticate: (request) => userFromCookie(request.headers.cookie),
 * });
 * const { status, headers, body } = await answer(
 *   {
 *     method: request.method,
 *     path: request.url,
 *     header: (name) => request.headers[name],
 *     json: () => request.body,
 *   },
 *   request,
 * );
 * ```
 *
 * It always answers. Unexpected errors are reported to `onError`, and the client learns nothing
 * but the status 500.
 */
export function createProtocolHandler<P, R>(
  sync: SynclithServer<P>,
  options: ProtocolHandlerOptions<P, R>,
): (request: ProtocolRequest, original: R) => Promise<ProtocolResponse> {
  const require = async (original: R): Promise<P> => {
    const principal = await identified(() => options.authenticate(original));
    if (principal !== null) return principal;
    sync.metrics.record('unauthenticated_requests');
    throw new ProtocolError('unauthenticated', 'Sign in first.', 401);
  };

  const answer = async (request: ProtocolRequest, original: R): Promise<ProtocolResponse> => {
    const [full] = request.path.split('?') as [string];
    const path = pathBelow(options.basePath ?? '', full);
    const dataset = path === null ? undefined : /^\/datasets\/([^/]+)$/.exec(path)?.[1];
    if (path !== '/sync' && path !== '/manifest' && dataset === undefined) {
      throw new ProtocolError('not_found', 'There is no such endpoint.', 404);
    }
    const allowed = path === '/sync' ? ['POST'] : ['GET', 'HEAD'];
    if (!allowed.includes(request.method)) {
      return refuse(new ProtocolError('method_not_allowed', `Use ${allowed[0]}.`, 405), {
        Allow: allowed.join(', '),
      });
    }

    const principal = await require(original);
    if (path === '/sync') {
      return respond(await sync.handleSync(principal, await request.json()));
    }
    if (dataset === undefined) {
      return respond(
        JSON.stringify({
          protocol: PROTOCOL_VERSION,
          context: sync.contextKey(principal),
          versions: await sync.versions(principal),
        }),
      );
    }
    return answerDataset(principal, decoded(dataset), request.header('if-none-match'));
  };

  /** One dataset with a standard ETag, for clients that do not use the library. */
  const answerDataset = async (
    principal: P,
    name: string | null,
    ifNoneMatch: string | null | undefined,
  ): Promise<ProtocolResponse> => {
    const missing = new ProtocolError('unavailable', 'No such dataset.', 404);
    if (name === null) throw missing;
    const caching = { 'Cache-Control': 'private, no-cache', Vary: 'Cookie, Authorization' };
    const known = await sync.versions(principal);
    const version = Object.hasOwn(known, name) ? known[name] : undefined;
    if (version !== undefined && etagMatches(ifNoneMatch, version)) {
      return { status: 304, headers: { ...caching, ETag: `"${version}"` }, body: null };
    }
    const result = await sync.fetch(principal, name);
    if (!result) throw missing;
    return respond(result.data, { ...caching, ETag: `"${result.version}"` });
  };

  return async (request, original) => {
    let response: ProtocolResponse;
    try {
      response = await answer(request, original);
    } catch (error) {
      if (!(error instanceof ProtocolError)) sync.report(error, 'a request failed');
      response = refuse(error instanceof ProtocolError ? error : internalError());
    }
    return request.method === 'HEAD' ? { ...response, body: null } : response;
  };
}

const internalError = () => new ProtocolError('internal_error', 'Internal server error.', 500);

const JSON_TYPE = { 'Content-Type': 'application/json' };

/** Nobody on the way may keep it, unless `caching` says something else. */
function respond(body: string, caching?: Readonly<Record<string, string>>): ProtocolResponse {
  const headers = { ...JSON_TYPE, 'Cache-Control': 'no-store', ...caching };
  return { status: 200, headers, body };
}

function refuse(error: ProtocolError, headers: Record<string, string> = {}): ProtocolResponse {
  return {
    status: error.status,
    headers: { ...JSON_TYPE, 'Cache-Control': 'no-store', ...headers },
    body: JSON.stringify(error),
  };
}

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Whether `If-None-Match` names the current version. The comparison is weak, as RFC 9110 asks
 * for: a proxy that compresses the response turns `"v"` into `W/"v"`, and the client sends that
 * back. Versions contain no commas.
 */
function etagMatches(header: string | null | undefined, version: string): boolean {
  return (header ?? '')
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === `"${version}"`);
}

/** Runs the application's authentication. Frameworks throw instead of returning nothing. */
export async function identified<P>(
  authenticate: () => Awaitable<P | null | undefined>,
): Promise<P | null> {
  try {
    const principal = await authenticate();
    return isNobody(principal) ? null : principal;
  } catch (error) {
    const { status, statusCode } = Object(error) as { status?: unknown; statusCode?: unknown };
    if ([401, 403].includes((status ?? statusCode) as number)) return null;
    throw error;
  }
}

/** A header as `node:http` has it, which may have arrived several times. */
export function headerOf(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** Collects a body, up to the limit of the protocol. */
export class Body {
  #chunks: Uint8Array[] = [];
  #size = 0;

  constructor(contentLength: string | null | undefined) {
    this.#check(Number(contentLength ?? 0));
  }

  add(chunk: Uint8Array): void {
    this.#size += chunk.byteLength;
    this.#check(this.#size);
    this.#chunks.push(chunk);
    // Every chunk takes a hundred bytes and more, also if it brings only one.
    if (this.#chunks.length === MAX_CHUNKS) this.#chunks = [Buffer.concat(this.#chunks)];
  }

  parse(): unknown {
    return parseJson(Buffer.concat(this.#chunks));
  }

  #check(size: number): void {
    if (size <= MAX_BODY_BYTES) return;
    throw new ProtocolError('payload_too_large', 'Request body is too large.', 413);
  }
}

/**
 * Reads a body from a stream. Not with `for await`: leaving the loop early would destroy the
 * connection, and the client would never learn what was wrong.
 */
export function readJson(stream: Readable, contentLength: string | undefined): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const refuse = (error: unknown) => {
      // What still arrives is thrown away.
      stream.off('data', add).resume();
      reject(error);
    };
    let body: Body;
    const add = (chunk: Buffer | string) => {
      try {
        body.add(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      } catch (error) {
        refuse(error);
      }
    };
    // The answer to this is rarely sent, because there is nobody left to send it to.
    const gone = () => reject(new ProtocolError('bad_request', 'The body could not be read.'));
    stream.once('error', gone);
    stream.once('close', gone);
    // It has said so already, and will not repeat it.
    if (stream.destroyed) return gone();
    try {
      body = new Body(contentLength);
    } catch (error) {
      return refuse(error);
    }
    stream.once('end', () => {
      try {
        resolve(body.parse());
      } catch (error) {
        reject(error);
      }
    });
    // Somebody may have paused it, and then listening is not enough.
    stream.on('data', add).resume();
  });
}

/** Keeps what the answer depends on already, for example because of a middleware for CORS. */
export function keepVary(
  headers: Readonly<Record<string, string>>,
  existing: unknown,
): Readonly<Record<string, string>> {
  const own = headers['Vary'];
  return own && existing ? { ...headers, Vary: `${String(existing)}, ${own}` } : headers;
}

export function parseJson(body: Uint8Array | string): unknown {
  try {
    const text =
      typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body);
    return JSON.parse(text);
  } catch {
    throw new ProtocolError('bad_request', 'Request body is not valid JSON.');
  }
}

/** Path below `basePath`, or `null` if it is somewhere else. */
export function pathBelow(basePath: string, path: string): string | null {
  const base = basePath.replace(/\/$/, '');
  if (base === '') return path;
  return path.startsWith(`${base}/`) ? path.slice(base.length) : null;
}
