import { randomInt } from 'node:crypto';

export type Awaitable<T> = T | Promise<T>;

/** Counter shared by every partition of a dataset. */
export const ALL_PARTITIONS = '*';

export interface RevisionKey {
  readonly partition: string;
  readonly dataset: string;
}

const EPOCH_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export const newEpoch = (): string =>
  Array.from({ length: 8 }, () => EPOCH_ALPHABET[randomInt(EPOCH_ALPHABET.length)]).join('');

/** Encodes a partition so that values of users can never collide with `ALL_PARTITIONS`. */
export const partitionKey = (partition: string | null): string =>
  partition === null ? ALL_PARTITIONS : `=${partition}`;

/** Counter that grows when the permissions of one identity change. */
export const accessKey = (identity: string): string => `@${identity}`;

/** Committed revisions, all from one moment. */
export class Snapshot {
  readonly epoch: string;
  readonly #revisions = new Map<string, number>();
  readonly #rows: readonly RevisionKey[];

  constructor(epoch: string, rows: Iterable<RevisionKey & { readonly revision: number }> = []) {
    this.epoch = epoch;
    const list = [...rows];
    this.#rows = list;
    for (const row of list) this.#revisions.set(identify(row), row.revision);
  }

  /** One counter, 0 if it has never been increased. */
  count(partition: string, dataset: string): number {
    return this.#revisions.get(identify({ partition, dataset })) ?? 0;
  }

  /**
   * Effective revision of a dataset inside a partition: the sum of the shared counter and the
   * partition's own one. Both only ever grow, so the sum does too, and a change of all
   * partitions is one update instead of one for each.
   */
  revision(dataset: string, partition: string | null): number {
    const shared = this.count(ALL_PARTITIONS, dataset);
    return partition === null ? shared : shared + this.count(partitionKey(partition), dataset);
  }

  /** Whether anything has changed in these partitions since an earlier snapshot. */
  differsIn(partitions: ReadonlySet<string>, earlier: Snapshot): boolean {
    return (
      this.epoch !== earlier.epoch ||
      this.#rows.some(
        ({ partition, dataset }) =>
          partitions.has(partition) &&
          this.count(partition, dataset) !== earlier.count(partition, dataset),
      )
    );
  }

  equals(other: Snapshot): boolean {
    return (
      this.epoch === other.epoch &&
      this.#revisions.size === other.#revisions.size &&
      [...this.#revisions].every(([key, revision]) => other.#revisions.get(key) === revision)
    );
  }
}

/** Unambiguous, whatever characters the names contain. */
const identify = ({ partition, dataset }: RevisionKey) =>
  `${partition.length}:${partition}${dataset}`;

/**
 * Where revisions live. A store for a synchronous database may return plain values instead of
 * promises.
 *
 * `Tx` is whatever takes part in the transaction of the caller: a client of `pg`, a database of
 * `node:sqlite`. `Own` is what the store itself runs transactions on.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- for code that does not care
export interface VersionStore<Tx = any, Own = Tx> {
  /** Reads committed revisions of the given partition keys. */
  read(partitions: ReadonlySet<string>): Awaitable<Snapshot>;
  /** Reads revisions inside of `tx` and keeps them from changing until it ends. */
  readLocked(
    partitions: ReadonlySet<string>,
    datasets: ReadonlySet<string>,
    tx: Tx | undefined,
  ): Awaitable<Snapshot>;
  /** Increases revisions as part of `tx`. */
  bump(keys: readonly RevisionKey[], tx: Tx | undefined): Awaitable<void>;
  /** Invalidates every version handed out so far. */
  rotateEpoch(): Awaitable<string>;
  /**
   * Resolves when loaders see only what is committed. Optional, for databases where they share a
   * connection with transactions.
   */
  settled?(): Awaitable<void>;
  /**
   * Increases revisions in a transaction of its own, for data that has been committed already.
   * Optional, for audits that repair what they find.
   */
  bumpAlone?(keys: readonly RevisionKey[]): Awaitable<void>;
  /**
   * Calls `onChange` whenever another process may have committed something, and once when it begins
   * to hear of it. It runs until `signal` is aborted, and rejects when it can no longer hear
   * anything. Optional. Polling goes on in any case.
   */
  listen?(onChange: () => void, signal: AbortSignal): Promise<void>;
  /** Runs `work` in a transaction. Optional, for `sync.transaction()`. */
  transaction?<T>(work: (tx: Own) => Awaitable<T>): Awaitable<T>;
}

/**
 * Keeps revisions in the memory of the process.
 *
 * Suits tests, and services with a single process whose reference data lives in code or
 * configuration. Every restart begins a new epoch, so clients download everything once. Do not
 * use it with several processes: each would count for itself.
 */
export class MemoryVersionStore implements VersionStore<never> {
  #epoch = newEpoch();
  readonly #rows = new Map<string, RevisionKey & { revision: number }>();

  read(partitions: ReadonlySet<string>): Snapshot {
    return new Snapshot(
      this.#epoch,
      [...this.#rows.values()].filter(({ partition }) => partitions.has(partition)),
    );
  }

  readLocked(
    partitions: ReadonlySet<string>,
    _datasets: ReadonlySet<string>,
    tx?: undefined,
  ): Snapshot {
    refuseTransaction(tx);
    return this.read(partitions);
  }

  bump(keys: readonly RevisionKey[], tx?: undefined): void {
    refuseTransaction(tx);
    for (const key of keys) {
      const id = identify(key);
      this.#rows.set(id, { ...key, revision: (this.#rows.get(id)?.revision ?? 0) + 1 });
    }
  }

  bumpAlone(keys: readonly RevisionKey[]): void {
    this.bump(keys);
  }

  rotateEpoch(): string {
    this.#epoch = newEpoch();
    return this.#epoch;
  }
}

function refuseTransaction(tx: unknown): void {
  if (tx === undefined || tx === null) return;
  // Ignoring it would publish the version before the data is committed. Clients would keep the
  // old data under the new version, and nothing would repair that.
  throw new TypeError(
    'MemoryVersionStore cannot join a transaction. Use PostgresVersionStore or ' +
      'SqliteVersionStore for data that lives in a database.',
  );
}
