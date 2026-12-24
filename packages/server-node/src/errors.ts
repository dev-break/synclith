/** Base class of every error the library throws on purpose. */
export class SynclithError extends Error {
  override readonly name: string = 'SynclithError';
}

/** The client sent a request that does not follow the protocol. */
export class ProtocolError extends SynclithError {
  override readonly name: string = 'ProtocolError';

  constructor(
    readonly code: string,
    message: string,
    /** Status of the HTTP response. */
    readonly status = 400,
  ) {
    super(message);
  }

  /** Body of the response. `JSON.stringify(error)` uses it. */
  toJSON(): { error: { code: string; message: string } } {
    return { error: { code: this.code, message: this.message } };
  }
}

/**
 * The request was made for somebody else than the user who is signed in.
 *
 * This happens when a tab still belongs to user A while the cookies already belong to user B.
 * Answering would put the data of B into the cache of A.
 */
export class ContextMismatchError extends ProtocolError {
  override readonly name = 'ContextMismatchError';

  constructor() {
    super(
      'context_mismatch',
      "The authenticated session does not match the client's cache context.",
      409,
    );
  }
}

/** A business operation relied on reference data that is no longer current. */
export class StaleReferenceError extends SynclithError {
  override readonly name = 'StaleReferenceError';
  readonly status = 409;

  constructor(
    /** Current version of each outdated dataset, `null` if the user has no access any more. */
    readonly datasets: Readonly<Record<string, string | null>>,
  ) {
    super(`Reference data is out of date: ${Object.keys(datasets).sort(byCodePoint).join(', ')}`);
  }

  /** Body of the response, as `client.resolveStale()` understands it. */
  toJSON(): {
    error: { code: string; message: string; datasets: Readonly<Record<string, string | null>> };
  } {
    return {
      error: { code: 'stale_reference', message: this.message, datasets: this.datasets },
    };
  }
}

/**
 * Order of Unicode code points. Python and PostgreSQL (`COLLATE "C"`) sort this way, JavaScript
 * by itself does not. Locks are taken in this order, so all servers have to agree on it.
 */
export function byCodePoint(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a.charCodeAt(index);
    const right = b.charCodeAt(index);
    if (left === right) continue;
    // Surrogates stand for characters beyond U+FFFF, so they come after everything else.
    const isLeftSurrogate = left >= 0xd800 && left <= 0xdfff;
    const isRightSurrogate = right >= 0xd800 && right <= 0xdfff;
    if (isLeftSurrogate !== isRightSurrogate) return isLeftSurrogate ? 1 : -1;
    return left - right;
  }
  return a.length - b.length;
}
