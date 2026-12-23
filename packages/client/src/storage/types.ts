export interface StoredMeta {
  readonly name: string;
  readonly version: string;
  /** When the data was written. */
  readonly storedAt: number;
  /** Start of the most recent request in which the server confirmed this version. */
  readonly confirmedAt: number;
}

export interface StoredDataset extends StoredMeta {
  readonly data: unknown;
}

export type WriteOutcome =
  | 'stored'
  /** The same or a newer version is already there. */
  | 'superseded'
  /** Something unrelated to the request's base version is there. */
  | 'conflict'
  /** The cache was purged after the request started. */
  | 'purged';

export interface WriteCondition {
  /** Version the request was based on, `null` if there was none. */
  readonly base: string | null;
  /** Generation observed before the request started. */
  readonly generation: number;
}

export interface Inspection {
  readonly generation: number;
  readonly metas: ReadonlyMap<string, StoredMeta>;
}

/**
 * Persistence used by the client. Implement it to store data somewhere else.
 *
 * `write`, `confirm` and `remove` must be atomic: several tabs call them concurrently.
 */
export interface CacheStorage {
  readonly kind: 'persistent' | 'memory';
  /** Read everything that belongs to a context and mark the context as used. */
  load(context: string): Promise<readonly StoredDataset[]>;
  read(context: string, name: string): Promise<StoredDataset | null>;
  /** Read metadata without touching the data itself. */
  inspect(context: string, names: readonly string[]): Promise<Inspection>;
  write(context: string, entry: StoredDataset, condition: WriteCondition): Promise<WriteOutcome>;
  /** Record that the server confirmed these versions. Skips entries that have changed. */
  confirm(context: string, versions: ReadonlyMap<string, string>, at: number): Promise<void>;
  /** Delete an entry if it is still the one the request was based on. */
  remove(context: string, name: string, condition: WriteCondition): Promise<void>;
  /** Delete one context or everything, and refuse writes from requests already under way. */
  purge(context?: string): Promise<void>;
  /** Delete contexts that have not been used since `before`. */
  collect(before: number, keep: string): Promise<void>;
  close(): void;
}

/** Whether `at` replaces an earlier confirmation, or one from a clock that was ahead. */
export const isEarlier = (existing: number, at: number): boolean =>
  existing < at || existing > Date.now();
