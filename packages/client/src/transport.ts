import { SynclithError } from './errors.js';

export const PROTOCOL_VERSION = 1;

export interface SyncRequest {
  readonly context: string;
  /** Versions the client has, `null` for datasets it has no copy of. */
  readonly known: Readonly<Record<string, string | null>>;
}

export interface SyncResponse {
  readonly current: readonly string[];
  readonly changed: Readonly<Record<string, { readonly version: string; readonly data: unknown }>>;
  readonly ahead: readonly string[];
  readonly unavailable: readonly string[];
  readonly failed: readonly string[];
}

/** Exchanges versions for changes. Replace it to use something other than `fetch`. */
export type Transport = (request: SyncRequest, signal: AbortSignal) => Promise<SyncResponse>;

export interface HttpTransportOptions {
  /** Where the server library is mounted, e.g. `/api/synclith`. */
  baseUrl: string;
  /** Defaults to the global `fetch`. Pass a wrapper to add tracing or token refresh. */
  fetch?: typeof fetch;
  /** Extra headers, evaluated for every request. */
  headers?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  /** Default: 15 seconds. */
  timeoutMs?: number;
}

export function httpTransport(options: HttpTransportOptions): Transport {
  const url = `${options.baseUrl.replace(/\/$/, '')}/sync`;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return async ({ context, known }, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const either = AbortSignal.any([signal, timeout]);

    let status: number;
    let body: unknown;
    try {
      const headers = new Headers(await unlessAborted(options.headers?.(), either));
      headers.set('Content-Type', 'application/json');
      const response = await (options.fetch ?? fetch)(url, {
        method: 'POST',
        headers,
        credentials: options.credentials ?? 'same-origin',
        body: JSON.stringify({ protocol: PROTOCOL_VERSION, context, known }),
        signal: either,
      });
      status = response.status;
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    } catch (error) {
      if (timeout.aborted && !signal.aborted) {
        throw new SynclithError('timeout', `No answer within ${timeoutMs} ms`, { cause: error });
      }
      throw new SynclithError('network', 'The server could not be reached', { cause: error });
    }

    if (status === 200) return parseSyncResponse(body);
    const code = errorCode(body);
    if (status === 401) {
      throw new SynclithError('unauthorized', 'The session has ended', { status });
    }
    if (code === 'context_mismatch') {
      throw new SynclithError('context_mismatch', 'Another user is signed in', { status });
    }
    throw new SynclithError(
      code === 'unsupported_protocol' ? 'protocol' : 'network',
      `The server answered with status ${status}`,
      { status },
    );
  };
}

/** Waits for `value`, but not beyond the abort. The application's callback may never settle. */
function unlessAborted<T>(value: T | Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
    Promise.resolve(value).then(resolve, reject);
  });
}

function errorCode(body: unknown): unknown {
  return isRecord(body) && isRecord(body['error']) ? body['error']['code'] : undefined;
}

export function parseSyncResponse(body: unknown): SyncResponse {
  if (isRecord(body) && body['protocol'] === PROTOCOL_VERSION) {
    const { current, changed, ahead, unavailable, failed } = body;
    if (
      isStringArray(current) &&
      isStringArray(ahead) &&
      isStringArray(unavailable) &&
      isStringArray(failed) &&
      isRecord(changed) &&
      Object.values(changed).every(
        (entry) => isRecord(entry) && typeof entry['version'] === 'string' && 'data' in entry,
      )
    ) {
      return {
        current,
        ahead,
        unavailable,
        failed,
        changed: changed as SyncResponse['changed'],
      };
    }
  }
  throw new SynclithError('protocol', 'The response does not follow the Synclith protocol');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
