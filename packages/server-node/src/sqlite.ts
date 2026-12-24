import { SynclithError } from './errors.js';
import type { RevisionKey, VersionStore } from './store.js';
import { newEpoch, Snapshot } from './store.js';

/** A `DatabaseSync` of `node:sqlite`, or a `Database` of `better-sqlite3`. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as the libraries declare it
    all(...values: any[]): unknown[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run(...values: any[]): unknown;
  };
}

export interface SqliteStoreOptions {
  /** Default: `synclith_`. */
  prefix?: string;
}

/** How long a read waits for a transaction that is open on the same connection. */
const PATIENCE_MS = 5000;

/**
 * Keeps revisions in two small tables next to your data, for `node:sqlite` and `better-sqlite3`.
 *
 * SQLite is synchronous in Node.js, and so are `sync.bump()`, `sync.requireCurrent()` and
 * `sync.transaction()` with this store. The tables are the same as those of the Python library.
 * Servers in both languages can share a file.
 *
 * ```ts
 * const db = new DatabaseSync('app.db');
 * db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
 * const store = new SqliteVersionStore(db);
 * store.createTables();
 * ```
 */
export class SqliteVersionStore<
  D extends SqliteDatabase = SqliteDatabase,
> implements VersionStore<D> {
  readonly #db: D;
  readonly #versions: string;
  readonly #meta: string;

  constructor(db: D, { prefix = 'synclith_' }: SqliteStoreOptions = {}) {
    this.#db = db;
    this.#versions = quote(`${prefix}versions`);
    this.#meta = quote(`${prefix}meta`);
  }

  /** Creates the tables if they are missing. */
  createTables(): void {
    this.#db.exec(`CREATE TABLE IF NOT EXISTS ${this.#versions} (
  "partition" VARCHAR(200) NOT NULL,
  "dataset" VARCHAR(200) NOT NULL,
  "revision" BIGINT NOT NULL,
  "changed_at" DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY ("partition", "dataset")
)`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS ${this.#meta} (
  "key" VARCHAR(50) NOT NULL PRIMARY KEY,
  "value" VARCHAR(200) NOT NULL
)`);
    this.#ensureEpoch(this.#db);
  }

  // -- Reading -------------------------------------------------------------------------------

  async read(partitions: ReadonlySet<string>): Promise<Snapshot> {
    await this.settled();
    return this.#read(this.#db, partitions);
  }

  /**
   * On the connection of an open transaction, what is not committed yet is visible. It must not be
   * announced or delivered to anybody.
   */
  async settled(): Promise<void> {
    const deadline = performance.now() + PATIENCE_MS;
    while (isInTransaction(this.#db)) {
      if (performance.now() > deadline) {
        throw new SynclithError(
          'A transaction has been open for too long on the connection of the version store',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  readLocked(
    partitions: ReadonlySet<string>,
    datasets: ReadonlySet<string>,
    tx: D | undefined,
  ): Snapshot {
    const db = join(tx);
    // Writing takes the lock of the database, before anything is read. Nobody else can change
    // anything from here on until the transaction ends.
    const insert = db.prepare(
      `INSERT INTO ${this.#versions} ("partition", "dataset", "revision") VALUES (?, ?, 0)
ON CONFLICT DO NOTHING`,
    );
    for (const partition of partitions) {
      for (const dataset of datasets) insert.run(partition, dataset);
    }
    return this.#read(db, partitions);
  }

  /** Reads the epoch and the revisions with one statement, so they are from one moment. */
  #read(db: D, partitions: ReadonlySet<string>): Snapshot {
    const select = () =>
      db
        .prepare(
          `SELECT m."value" AS epoch, v."partition" AS partition, v."dataset" AS dataset,
  v."revision" AS revision
FROM ${this.#meta} AS m
LEFT JOIN ${this.#versions} AS v
  ON v."revision" > 0 AND v."partition" IN (SELECT value FROM json_each(?))
WHERE m."key" = 'epoch'`,
        )
        .all(JSON.stringify([...partitions])) as {
        epoch: string;
        partition: string | null;
        dataset: string;
        revision: number | bigint;
      }[];
    let rows = select();
    if (rows.length === 0) {
      this.#ensureEpoch(db);
      rows = select();
    }
    return new Snapshot(
      rows[0]!.epoch,
      rows.flatMap(({ partition, dataset, revision }) =>
        partition === null ? [] : { partition, dataset, revision: Number(revision) },
      ),
    );
  }

  // -- Writing -------------------------------------------------------------------------------

  bump(keys: readonly RevisionKey[], tx: D | undefined): void {
    const db = join(tx);
    const upsert = db.prepare(
      `INSERT INTO ${this.#versions} ("partition", "dataset", "revision") VALUES (?, ?, 1)
ON CONFLICT ("partition", "dataset")
DO UPDATE SET "revision" = "revision" + 1, "changed_at" = CURRENT_TIMESTAMP`,
    );
    for (const { partition, dataset } of keys) upsert.run(partition, dataset);
  }

  async bumpAlone(keys: readonly RevisionKey[]): Promise<void> {
    // There may be a transaction of somebody else on this connection, and another one may have
    // begun before it is our turn.
    do await this.settled();
    while (isInTransaction(this.#db));
    this.transaction((tx) => this.bump(keys, tx));
  }

  rotateEpoch(): string {
    if (isInTransaction(this.#db)) {
      throw new TypeError('rotateEpoch() must not be part of a transaction');
    }
    const epoch = newEpoch();
    this.#db
      .prepare(
        `INSERT INTO ${this.#meta} ("key", "value") VALUES ('epoch', ?)
ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
      )
      .run(epoch);
    return epoch;
  }

  /** `work` must not be asynchronous: whatever ran meanwhile would be part of the transaction. */
  transaction<T>(work: (tx: D) => T): T {
    const db = this.#db;
    // Takes the lock at once. A transaction that begins by reading could not get it later if
    // another process has written in between.
    db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = work(db);
      if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
        // What it does next would not be part of anything. Its failure is not interesting.
        (result as unknown as Promise<unknown>).then(undefined, () => undefined);
        throw new TypeError('A transaction of SQLite must not be asynchronous');
      }
      db.exec('COMMIT');
    } catch (error) {
      // SQLite ends the transaction by itself after some errors.
      if (isInTransaction(db)) db.exec('ROLLBACK');
      throw error;
    }
    return result;
  }

  #ensureEpoch(db: D): void {
    db.prepare(
      `INSERT INTO ${this.#meta} ("key", "value") VALUES ('epoch', ?) ON CONFLICT DO NOTHING`,
    ).run(newEpoch());
  }
}

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * Makes sure that there is a transaction. Otherwise the version would be committed on its own,
 * before or after the data. If the process stopped in between, a change would go unnoticed.
 */
function join<D extends SqliteDatabase>(tx: D | undefined): D {
  if (tx && isInTransaction(tx)) return tx;
  throw new TypeError(
    'Pass the database as "tx", inside of a transaction, so that the version is committed ' +
      'together with the data',
  );
}

function isInTransaction(db: SqliteDatabase): boolean {
  // node:sqlite has the first property, since Node.js 22.16. better-sqlite3 has the second.
  const { isTransaction, inTransaction } = db as {
    isTransaction?: boolean;
    inTransaction?: boolean;
  };
  const known = isTransaction ?? inTransaction;
  if (known !== undefined) return known;
  try {
    db.exec('BEGIN');
  } catch {
    return true;
  }
  db.exec('ROLLBACK');
  return false;
}
