export type SynclithErrorCode =
  /** The server could not be reached, or answered with an unexpected status. */
  | 'network'
  | 'timeout'
  /** The response does not follow the protocol. */
  | 'protocol'
  /** The session is missing or expired. */
  | 'unauthorized'
  /** The server authenticated somebody else than this client was activated for. */
  | 'context_mismatch'
  /** The server failed to produce this dataset. */
  | 'load_failed'
  /** The dataset does not exist or the user may not see it. */
  | 'unavailable'
  /** The server knows only an older revision than the one stored here. */
  | 'server_behind'
  /** The structure version differs from what this build of the application expects. */
  | 'schema_mismatch'
  /** `validate` rejected the data. */
  | 'invalid_data'
  | 'storage'
  /** The context was closed while waiting. */
  | 'deactivated';

export class SynclithError extends Error {
  override readonly name = 'SynclithError';

  constructor(
    readonly code: SynclithErrorCode,
    message: string,
    options?: { cause?: unknown; dataset?: string; status?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.dataset = options?.dataset;
    this.status = options?.status;
  }

  readonly dataset: string | undefined;
  readonly status: number | undefined;
}

export function toSynclithError(error: unknown): SynclithError {
  if (error instanceof SynclithError) return error;
  return new SynclithError('network', error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}
