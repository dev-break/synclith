import { createHash } from 'node:crypto';
import { byCodePoint } from './errors.js';
import { listen } from './listen.js';
import type { RevisionKey, VersionStore } from './store.js';
import { newEpoch, Snapshot } from './store.js';

/**
 * Anything that runs a statement with `$1`, `$2` and so on. Clients of `pg` do, and the
 * `EntityManager` of TypeORM. For other libraries, a function of one line is enough:
 *
 * ```ts
 * const tx = { query: (text, values = []) => prismaTx.$queryRawUnsafe(text, ...values) };
 * ```
 */
export interface PostgresQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows of any library
  query(text: string, values?: any[]): Promise<{ rows: any[] } | any[]>;
}

export interface PostgresClient extends PostgresQueryable {
  release(error?: Error | boolean): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as `pg` declares them
  on?(event: 'error', listener: (error: any) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off?(event: 'error', listener: (error: any) => void): unknown;
}

/**
 * A `Pool` of `pg`. `connect` is only needed for `createTables()`, `transaction()` and the option
 * `notify`.
 */
export interface PostgresPool extends PostgresQueryable {
  connect?(): Promise<PostgresClient>;
}

/** What `connect()` of a pool returns. `pg` declares it twice, the other one takes a callback. */
type ClientOf<P> = P extends {
  connect: { (): Promise<infer C>; (callback: never): unknown };
}
  ? C
  : PostgresClient;

export interface PostgresStoreOptions {
  /** Schema of the tables. Default: wherever the search path finds them, or its first one. */
  schema?: string;
  /** Default: `synclith_`. */
  prefix?: string;
  /**
   * Tell other processes about a change with `NOTIFY` of PostgreSQL, and hear of theirs with
   * `LISTEN`, instead of waiting for the next poll. Keeps one connection of the pool while clients
   * are connected. All processes need it. Default: `false`.
   */
  notify?: boolean;
}

const OUTSIDE =
  'Pass the client that runs the transaction as "tx", after BEGIN, so that the version is ' +
  'committed together with the data';

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

function tablesOf({ schema, prefix = 'synclith_', notify = false }: PostgresStoreOptions) {
  const place = schema === undefined ? '' : `${quote(schema)}.`;
  return {
    versions: `${place}${quote(`${prefix}versions`)}`,
    meta: `${place}${quote(`${prefix}meta`)}`,
    /** Where changes are announced, if they are. */
    channel: notify ? `${prefix}versions` : null,
  };
}

/** Statements that create the tables, for your migrations. They are the same as in Python. */
export function postgresTables(options: PostgresStoreOptions = {}): string[] {
  const { versions, meta } = tablesOf(options);
  return [
    `CREATE TABLE IF NOT EXISTS ${versions} (
  "partition" varchar(200) NOT NULL,
  "dataset" varchar(200) NOT NULL,
  "revision" bigint NOT NULL,
  "changed_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("partition", "dataset")
)`,
    `CREATE TABLE IF NOT EXISTS ${meta} (
  "key" varchar(50) PRIMARY KEY,
  "value" varchar(200) NOT NULL
)`,
  ];
}

/**
 * Keeps revisions in two small tables next to your data.
 *
 * A revision is increased by the transaction that changes the data, so the two are consistent
 * by construction. The tables are the same as those of the Python library. Servers in both
 * languages can share them.
 *
 * ```ts
 * const store = new PostgresVersionStore(new pg.Pool());
 * await store.createTables();
 * ```
 */
export class PostgresVersionStore<P extends PostgresPool = PostgresPool> implements VersionStore<
  PostgresQueryable,
  ClientOf<P>
> {
  readonly #pool: P;
  readonly #options: PostgresStoreOptions;
  readonly #versions: string;
  readonly #meta: string;
  readonly #channel: string | null;
  /** Only there if it was asked for. */
  declare readonly listen?: (onChange: () => void, signal: AbortSignal) => Promise<void>;
  /** What has been started in the transactions of `transaction()` and is not finished yet. */
  readonly #unfinished = new WeakMap<object, Set<Promise<unknown>>>();

  constructor(pool: P, options: PostgresStoreOptions = {}) {
    this.#pool = pool;
    this.#options = options;
    const { versions, meta, channel } = tablesOf(options);
    this.#versions = versions;
    this.#meta = meta;
    this.#channel = channel;
    if (channel !== null) {
      if (Buffer.byteLength(channel) > 63) {
        throw new RangeError('The name of a channel may have 63 bytes. Use a shorter prefix');
      }
      const { connect } = pool;
      if (!connect) throw new TypeError('This pool cannot connect() to listen for changes');
      if ((pool as { options?: { max?: number } }).options?.max === 1) {
        throw new RangeError('Listening for changes would take the only connection of this pool');
      }
      const place = {
        connect: () => connect.call(pool),
        query: (text: string, values?: unknown[]) => pool.query(text, values),
      };
      this.listen = (onChange, signal) => listen(place, channel, onChange, signal);
    }
  }

  /** Creates the tables if they are missing. See `postgresTables()` for migrations. */
  async createTables(): Promise<void> {
    await this.transaction(async (tx) => {
      // "IF NOT EXISTS" does not help two processes that start at the same moment.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [this.#meta]);
      const [found] = rowsOf(
        await tx.query(
          'SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS found',
          [this.#versions, this.#meta],
        ),
      );
      // The application may not be allowed to create tables, because migrations do that.
      if (found!['found'] !== true) {
        for (const statement of postgresTables(this.#options)) await tx.query(statement);
      }
      await this.#ensureEpoch(tx);
    });
  }

  // -- Reading -------------------------------------------------------------------------------

  async read(partitions: ReadonlySet<string>): Promise<Snapshot> {
    return this.#read(this.#pool, partitions, true);
  }

  readLocked(
    partitions: ReadonlySet<string>,
    datasets: ReadonlySet<string>,
    tx: PostgresQueryable | undefined,
  ): Promise<Snapshot> {
    return this.#within(tx, () => this.#readLocked(partitions, datasets, tx));
  }

  async #readLocked(
    partitions: ReadonlySet<string>,
    datasets: ReadonlySet<string>,
    given: PostgresQueryable | undefined,
  ): Promise<Snapshot> {
    const tx = await this.#join(given);
    const share = `SELECT "revision" FROM ${this.#versions}
WHERE "partition" = ANY($1::text[]) AND "dataset" = ANY($2::text[])
ORDER BY "partition" COLLATE "C", "dataset" COLLATE "C"
FOR SHARE`;
    const [found] = rowsOf(
      await tx.query(
        `SELECT count(*) AS n FROM ${this.#versions}
WHERE "partition" = ANY($1::text[]) AND "dataset" = ANY($2::text[])`,
        [[...partitions], [...datasets]],
      ),
    );
    if (Number(found!['n']) === partitions.size * datasets.size) {
      await tx.query(share, [[...partitions], [...datasets]]);
      return this.#read(tx, partitions);
    }
    // A row that does not exist cannot be locked, so this makes sure it does. New rows are locked
    // as well. Creating all of them first would break the order in which bump() takes its locks,
    // and the two could wait for each other. So it goes one by one, until every row exists.
    for (const partition of [...partitions].sort(byCodePoint)) {
      for (const dataset of [...datasets].sort(byCodePoint)) {
        await tx.query(
          `INSERT INTO ${this.#versions} ("partition", "dataset", "revision")
VALUES ($1, $2, 0) ON CONFLICT DO NOTHING`,
          [partition, dataset],
        );
        await tx.query(share, [[partition], [dataset]]);
      }
    }
    return this.#read(tx, partitions);
  }

  /** Reads the epoch and the revisions with one statement, so they are from one moment. */
  async #read(
    on: PostgresQueryable,
    partitions: ReadonlySet<string>,
    isForOthers = false,
  ): Promise<Snapshot> {
    const select = async () =>
      rowsOf(
        await on.query(
          `SELECT m."value" AS epoch, v."partition", v."dataset", v."revision",
  txid_current_if_assigned() IS NOT NULL AS uncommitted
FROM ${this.#meta} AS m
LEFT JOIN ${this.#versions} AS v ON v."revision" > 0 AND v."partition" = ANY($1::text[])
WHERE m."key" = 'epoch'`,
          [[...partitions]],
        ),
      );
    let rows = await select();
    if (rows.length === 0) {
      await this.#ensureEpoch(on);
      rows = await select();
    } else if (isForOthers && rows[0]!['uncommitted'] === true) {
      // A single client instead of a pool. It sees the changes of its own transaction, and they
      // would be announced although they may never be committed.
      throw new TypeError('The version store needs a pool, and not a client with a transaction');
    }
    return new Snapshot(
      String(rows[0]!['epoch']),
      rows
        .filter((row) => row['partition'] !== null)
        .map((row) => ({
          partition: String(row['partition']),
          dataset: String(row['dataset']),
          revision: Number(row['revision']),
        })),
    );
  }

  // -- Writing -------------------------------------------------------------------------------

  bump(keys: readonly RevisionKey[], tx: PostgresQueryable | undefined): Promise<void> {
    return this.#within(tx, () => this.#bump(keys, tx));
  }

  async #bump(keys: readonly RevisionKey[], tx: PostgresQueryable | undefined): Promise<void> {
    // The mistake that is easy to make, noticed before anything happens.
    if (!tx || Object.is(tx, this.#pool)) throw new TypeError(OUTSIDE);
    if (keys.length === 0) return;
    await this.#increase(keys, tx);
    // Afterwards, so that the version is part of the transaction even if somebody has forgotten to
    // wait for it before the commit.
    await this.#join(tx);
  }

  async #increase(keys: readonly RevisionKey[], on: PostgresQueryable): Promise<void> {
    // The rows stay locked until the transaction ends. Changes to the same dataset at the same
    // time therefore commit in the order of their revisions. The keys are sorted, see
    // readLocked().
    const rows = keys.map((_, index) => `($${2 * index + 1}, $${2 * index + 2}, 1)`);
    await on.query(
      `INSERT INTO ${this.#versions} AS v ("partition", "dataset", "revision")
VALUES ${rows.join(', ')}
ON CONFLICT ("partition", "dataset")
DO UPDATE SET "revision" = v."revision" + 1, "changed_at" = now()`,
      keys.flatMap(({ partition, dataset }) => [partition, dataset]),
    );
    await this.#announce(on);
  }

  /**
   * PostgreSQL delivers it after the commit, once per transaction, and not at all after a rollback.
   */
  async #announce(on: PostgresQueryable): Promise<void> {
    if (this.#channel === null) return;
    // As text, because Prisma refuses to read a result without a type.
    await on.query("SELECT pg_notify($1, '')::text AS announced", [this.#channel]);
  }

  async bumpAlone(keys: readonly RevisionKey[]): Promise<void> {
    // Two statements without a transaction, but in the right order. Not every pool can connect() to
    // run one.
    await this.#increase(keys, this.#pool);
  }

  async rotateEpoch(): Promise<string> {
    const epoch = newEpoch();
    await this.#pool.query(
      `INSERT INTO ${this.#meta} ("key", "value") VALUES ('epoch', $1)
ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
      [epoch],
    );
    await this.#announce(this.#pool);
    return epoch;
  }

  async transaction<T>(work: (tx: ClientOf<P>) => Promise<T> | T): Promise<T> {
    if (!this.#pool.connect) throw new TypeError('This pool cannot connect() to run transactions');
    const client = await this.#pool.connect();
    let broken: Error | undefined;
    // `pg` reports the loss of a connection as an event, too. While the client is not in the
    // pool, nobody would listen, and that ends the process.
    const onError = (error: Error) => (broken = error);
    client.on?.('error', onError);
    const unfinished = new Set<Promise<unknown>>();
    this.#unfinished.set(client, unfinished);
    try {
      await client.query('BEGIN');
      const result = await work(client as ClientOf<P>);
      if (unfinished.size > 0) {
        // Whatever it does after the commit would not be part of the transaction.
        await Promise.allSettled(unfinished);
        throw new Error('bump(), accessChanged() or requireCurrent() was called without "await"');
      }
      const committed = (await client.query('COMMIT')) as { command?: string };
      // This is how PostgreSQL ends a transaction in which a statement has failed. It is not an
      // error for it, but somebody has caught one and carried on.
      if (committed.command === 'ROLLBACK') {
        throw new Error('The transaction was rolled back, because a statement in it has failed');
      }
      return result;
    } catch (error) {
      // Whatever is still under way must not end up in the transaction of the next one.
      await Promise.allSettled(unfinished);
      await client.query('ROLLBACK').catch((failure: unknown) => {
        // The connection is gone, or in a state nobody knows. It must not go back to the pool.
        broken = failure instanceof Error ? failure : new Error(String(failure));
      });
      throw error;
    } finally {
      this.#unfinished.delete(client);
      client.off?.('error', onError);
      client.release(broken);
    }
  }

  /** Notes what runs in a transaction of `transaction()`, which waits for it. */
  #within<T>(tx: PostgresQueryable | undefined, run: () => Promise<T>): Promise<T> {
    const running = run();
    const unfinished = tx && this.#unfinished.get(tx);
    if (unfinished) {
      const done = () => unfinished.delete(running);
      unfinished.add(running);
      running.then(done, done);
    }
    return running;
  }

  async #ensureEpoch(on: PostgresQueryable): Promise<void> {
    await on.query(
      `INSERT INTO ${this.#meta} ("key", "value") VALUES ('epoch', $1) ON CONFLICT DO NOTHING`,
      [newEpoch()],
    );
  }

  /**
   * Makes sure that `tx` is a transaction. Outside of one, for example on the pool, the new
   * version would become visible before the data. Clients would keep the old data under the new
   * version, and nothing would repair that.
   */
  async #join(tx: PostgresQueryable | undefined): Promise<PostgresQueryable> {
    if (!tx) throw new TypeError(OUTSIDE);
    try {
      // Every query takes this lock. What matters is that PostgreSQL refuses this statement
      // outside of a transaction.
      await tx.query(`LOCK TABLE ${this.#meta} IN ACCESS SHARE MODE`);
      return tx;
    } catch (error) {
      if (sqlState(error) === '25P01') throw new TypeError(OUTSIDE, { cause: error });
      throw error;
    }
  }
}

/**
 * Statements for triggers that count a change of a table as a change of a dataset.
 *
 * With them, no code has to call `bump()`, whatever library, service or person writes to the
 * table. Like everything else, counting belongs to the transaction that makes the change. The
 * triggers fire once per statement, however many rows it affects. They are the same as those of
 * the Python library, so it does not matter which of the two creates them.
 *
 * Create them again after `notify` of the store has changed. The triggers announce changes
 * themselves.
 */
export function postgresTriggers(options: {
  table: string;
  dataset: string;
  /** Column that holds the partition of a row. Without it, each change concerns all of them. */
  partitionColumn?: string;
  /** Schema of the table. */
  schema?: string;
  /** Options of the version store. */
  store?: PostgresStoreOptions;
}): string[] {
  const { table, dataset, partitionColumn, schema } = options;
  const { versions, channel } = tablesOf(options.store ?? {});
  const announce = channel === null ? '' : `\n  PERFORM pg_notify(${literal(channel)}, '');`;
  const target = schema === undefined ? quote(table) : `${quote(schema)}.${quote(table)}`;
  // PostgreSQL cuts identifiers off at 63 bytes, which could make long names collide.
  const digest = createHash('sha256')
    .update(`${schema ?? 'None'}.${table}.${dataset}`)
    .digest('hex')
    .slice(0, 8);
  const start = Buffer.from(table).subarray(0, 30);
  // "stream" leaves out a character that has been cut in half.
  const name = `synclith_${new TextDecoder().decode(start, { stream: true })}_${digest}`;

  const statements = (suffix: string, events: string, source: string, referencing = '') => {
    const trigger = quote(name + suffix);
    return [
      `CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ${versions} AS v ("partition", "dataset", "revision")
  ${source}
  ON CONFLICT ("partition", "dataset")
  DO UPDATE SET revision = v.revision + 1, changed_at = now();${announce}
  RETURN NULL;
END $$`,
      `DROP TRIGGER IF EXISTS ${trigger} ON ${target}`,
      `CREATE TRIGGER ${trigger} AFTER ${events} ON ${target} ${referencing} FOR EACH STATEMENT EXECUTE FUNCTION ${trigger}()`,
    ];
  };

  const everything = `VALUES ('*', ${literal(dataset)}, 1)`;
  if (partitionColumn === undefined) {
    return statements('_any', 'INSERT OR UPDATE OR DELETE OR TRUNCATE', everything);
  }
  const changes = [
    ['INSERT', { NEW: 'new_rows' }],
    ['UPDATE', { OLD: 'old_rows', NEW: 'new_rows' }],
    ['DELETE', { OLD: 'old_rows' }],
  ] as const;
  return [
    ...statements('_truncate', 'TRUNCATE', everything),
    ...changes.flatMap(([event, tables]) => {
      const rows = Object.values(tables)
        .map((alias) => `SELECT ${quote(partitionColumn)} AS p FROM ${alias}`)
        .join(' UNION ');
      return statements(
        `_${event.toLowerCase()}`,
        event,
        // A row without a partition is shared, so it changes all of them.
        `SELECT DISTINCT coalesce('=' || changed.p::text, '*') COLLATE "C", ${literal(dataset)}, 1 ` +
          `FROM (${rows}) AS changed ORDER BY 1`,
        `REFERENCING ${Object.entries(tables)
          .map(([which, alias]) => `${which} TABLE AS ${alias}`)
          .join(' ')}`,
      );
    }),
  ];
}

const rowsOf = (result: { rows: unknown[] } | unknown[]) =>
  (Array.isArray(result) ? result : result.rows) as Record<string, unknown>[];

/** Libraries wrap errors of the database in their own. */
function sqlState(error: unknown): unknown {
  for (let current = error; current instanceof Object; current = (current as Error).cause) {
    const { code, driverError } = current as { code?: unknown; driverError?: { code?: unknown } };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    if (driverError?.code !== undefined) return driverError.code;
  }
  return undefined;
}
