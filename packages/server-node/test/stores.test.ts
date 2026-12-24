import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import { StaleReferenceError } from '../src/errors.js';
import type { PostgresQueryable } from '../src/postgres.js';
import { postgresTriggers, PostgresVersionStore } from '../src/postgres.js';
import type { SqliteDatabase } from '../src/sqlite.js';
import { SqliteVersionStore } from '../src/sqlite.js';
import type { VersionStore } from '../src/store.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build as create, EVE, Inbox, wait } from './helpers.js';

const POSTGRES_URL = process.env['SYNCLITH_TEST_POSTGRES_URL'];

/** What the tests need to do in a database, whatever it is. */
interface Database<Tx> {
  store: VersionStore<Tx>;
  /** A second process, or what looks like one. */
  another(): Promise<VersionStore<Tx>>;
  insert(tx: Tx, code: string, name: string): Promise<void> | void;
  countries(): Promise<string[]> | string[];
  close(): Promise<void> | void;
}

const build = <Tx, Own>(
  store: VersionStore<Tx, Own>,
  database: { countries(): Promise<string[]> | string[] },
) =>
  create({ store })
    .dataset('countries', () => database.countries())
    .dataset('departments', { partition: ({ org }) => org, load: (_view) => [] });

const revisionOf = async (sync: SynclithServer<User>, name: string, user = ALICE) =>
  Number((await sync.versions(user))[name]!.split('.')[3]);

const require = createRequire(import.meta.url);

function sqlite(open: (path: string) => SqliteDatabase): () => Promise<Database<SqliteDatabase>> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), 'synclith-'));
    const connections: (SqliteDatabase & { close(): void })[] = [];
    const connect = () => {
      const db = open(join(directory, 'test.db')) as SqliteDatabase & { close(): void };
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
      connections.push(db);
      return db;
    };
    const db = connect();
    db.exec('CREATE TABLE countries (code TEXT PRIMARY KEY, name TEXT NOT NULL)');
    const store = new SqliteVersionStore(db);
    store.createTables();
    store.createTables();
    return {
      store,
      another: async () => new SqliteVersionStore(connect()),
      insert: (tx, code, name) => {
        tx.prepare('INSERT INTO countries VALUES (?, ?)').run(code, name);
      },
      countries: () =>
        (db.prepare('SELECT name FROM countries ORDER BY code').all() as { name: string }[]).map(
          ({ name }) => name,
        ),
      close: () => {
        for (const connection of connections) connection.close();
        rmSync(directory, { recursive: true });
      },
    };
  };
}

const buildPostgres = ({ store, countries }: Awaited<ReturnType<typeof postgres>>) =>
  build(store, { countries });

async function postgres() {
  const schema = `node_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client(POSTGRES_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({
      connectionString: POSTGRES_URL!,
      options: `-csearch_path=${schema} -clock_timeout=5000`,
    });
    pools.push(pool);
    return pool;
  };
  const pool = connect();
  await pool.query('CREATE TABLE countries (code text PRIMARY KEY, name text NOT NULL)');
  const store = new PostgresVersionStore(pool);
  // Several processes that start at the same moment.
  await Promise.all([1, 2, 3].map(() => store.createTables()));
  return {
    pool,
    store,
    another: async () => new PostgresVersionStore(connect()),
    insert: async (tx: PostgresQueryable, code: string, name: string) => {
      await tx.query('INSERT INTO countries VALUES ($1, $2)', [code, name]);
    },
    countries: async () =>
      (await pool.query<{ name: string }>('SELECT name FROM countries ORDER BY code')).rows.map(
        ({ name }) => name,
      ),
    close: async () => {
      await Promise.all(pools.map((item) => item.end()));
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

const DATABASES: [string, (() => Promise<Database<never>>) | null][] = [
  ['node:sqlite', sqlite((path) => new DatabaseSync(path)) as never],
  [
    'better-sqlite3',
    sqlite((path) => {
      const Database = require('better-sqlite3') as new (path: string) => SqliteDatabase;
      return new Database(path);
    }) as never,
  ],
  ['PostgreSQL', POSTGRES_URL ? (postgres as never) : null],
];

describe.each(DATABASES)('version store in %s', (_name, open) => {
  describe.skipIf(!open)('', () => {
    let database: Database<unknown>;
    let sync: SynclithServer<User>;

    beforeAll(async () => {
      database = (await open!()) as never;
    });
    afterAll(() => database.close());
    afterEach(async () => {
      for (const connection of sync.connections) connection.close();
    });
    const setup = async () => {
      sync = build(database.store, database);
      return revisionOf(sync, 'countries');
    };
    let code = 0;
    const insert = (tx: unknown, name: string) => database.insert(tx, String(code++), name);
    /** Runs a transaction that is synchronous if the database is. */
    const change = (name: string, end: () => void = () => undefined) =>
      sync.transaction((tx) => {
        const finish = () => {
          const done = sync.bump('countries', { tx });
          return done instanceof Promise ? done.then(end) : end();
        };
        const inserted = insert(tx, name);
        return inserted instanceof Promise ? inserted.then(finish) : finish();
      });

    it('commits version and data together', async () => {
      const before = await setup();
      await change('Kazakhstan');
      expect(await revisionOf(sync, 'countries')).toBe(before + 1);
      expect(await sync.sync(ALICE, { countries: null })).toContain('Kazakhstan');
    });

    it('announces a change right after the commit, without waiting for a poll', async () => {
      await setup();
      sync = create({ store: database.store, pollIntervalMs: 60_000 }).dataset(
        'countries',
        () => 1,
      );
      const box = new Inbox();
      sync.connect(BOB, box.send);
      await box.next('ready');
      await change('Germany');
      expect(await box.next('changed')).toHaveProperty('versions.countries');
    });

    it('repairs a change that nobody has reported in a transaction of its own', async () => {
      const before = await setup();
      await sync.fetch(ALICE, 'countries');
      expect(await sync.audit({ repair: true })).toEqual([]);
      await sync.transaction((tx) => insert(tx, 'Unreported')); // without bump()
      expect(await revisionOf(sync, 'countries')).toBe(before);
      expect(await sync.audit({ repair: true })).toMatchObject([{ dataset: 'countries' }]);
      expect(await revisionOf(sync, 'countries')).toBe(before + 1);
      expect((await sync.fetch(ALICE, 'countries'))!.data).toContain('Unreported');
      expect(await sync.audit()).toEqual([]);
    });

    it('leaves no trace of what is rolled back', async () => {
      const before = await setup();
      const box = new Inbox();
      sync.connect(ALICE, box.send);
      await box.next('ready');
      const failure = async () =>
        change('Nowhere', () => {
          throw new Error('changed my mind');
        });
      await expect(failure()).rejects.toThrow('changed my mind');
      sync.nudge();
      expect(await box.silence()).toEqual([]);
      expect(await revisionOf(sync, 'countries')).toBe(before);
      expect(await database.countries()).not.toContain('Nowhere');
    });

    it('refuses to count outside of a transaction', async () => {
      const before = await setup();
      const bump = async (tx?: unknown) => sync.bump('countries', tx ? { tx } : {});
      await expect(bump()).rejects.toThrow(/committed together/);
      const outside = (database as { pool?: unknown }).pool ?? (await outsideOf());
      await expect(bump(outside)).rejects.toThrow(/committed together/);
      const claimed = async () =>
        sync.requireCurrent(ALICE, {}, { datasets: ['countries'], tx: outside });
      await expect(claimed()).rejects.toThrow(/committed together/);
      expect(await revisionOf(sync, 'countries')).toBe(before);

      async function outsideOf() {
        let db: unknown;
        await sync.transaction((tx) => void (db = tx));
        return db;
      }
    });

    it('keeps versions across a restart, and shares them with other processes', async () => {
      await setup();
      await change('France');
      const other = build((await database.another()) as VersionStore<unknown>, database);
      expect(await other.versions(ALICE)).toEqual(await sync.versions(ALICE));
      const box = new Inbox();
      const connection = other.connect(ALICE, box.send);
      await box.next('ready');
      await change('Italy');
      const { countries } = await sync.versions(ALICE);
      expect(await box.next('changed')).toEqual({ type: 'changed', versions: { countries } });
      await sync.transaction((tx) => sync.accessChanged('acme:alice', { tx }));
      await box.next('manifest');
      connection.close();
    });

    it('counts partitions separately', async () => {
      await setup();
      const revisions = async () => [
        await revisionOf(sync, 'departments', ALICE),
        await revisionOf(sync, 'departments', EVE),
      ];
      const [acme, globex] = (await revisions()) as [number, number];
      await sync.transaction((tx) => sync.bump('departments', { partition: 'acme', tx }));
      expect(await revisions()).toEqual([acme + 1, globex]);
      await sync.transaction((tx) => sync.bump(['departments', 'departments'], { tx }));
      expect(await revisions()).toEqual([acme + 2, globex + 1]);
    });

    it('checks critical operations', async () => {
      await setup();
      const versions = await sync.versions(ALICE);
      const datasets = ['countries', 'departments'];
      const operation = async () =>
        sync.transaction((tx) => sync.requireCurrent(ALICE, versions, { datasets, tx }));
      await operation();
      await change('Spain');
      const error: unknown = await operation().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(StaleReferenceError);
      const { countries } = await sync.versions(ALICE);
      expect((error as StaleReferenceError).datasets).toEqual({ countries });
    });

    it('begins a new epoch on demand, or when it is missing', async () => {
      await setup();
      const before = await sync.versions(ALICE);
      const epoch = await sync.rotateEpoch();
      const after = await sync.versions(ALICE);
      expect(after['countries']).toBe(before['countries']!.replace(/^[^.]+/, epoch));
      const box = new Inbox();
      sync.connect(ALICE, box.send);
      await box.next('ready');
      await sync.rotateEpoch();
      expect(Object.keys((await box.next('changed')).versions)).toEqual([
        'countries',
        'departments',
      ]);
    });

    it('answers for more partitions than one query should name', async () => {
      await setup();
      await sync.transaction((tx) => sync.bump('departments', { partition: "o'reilly", tx }));
      const many = Array.from({ length: 40_000 }, (_, index) => `=org${index}`);
      const snapshot = await sync.store.read(new Set(['*', "=o'reilly", ...many]));
      expect(snapshot.revision('departments', "o'reilly")).toBeGreaterThan(0);
    });
  });
});

describe.skipIf(!POSTGRES_URL)('PostgreSQL without connect()', () => {
  it('can repair something as well', async () => {
    const database = await postgres();
    const { pool } = database;
    const store = new PostgresVersionStore({ query: (text, values) => pool.query(text, values) });
    const sync = build(store, database);
    const before = await revisionOf(sync, 'countries');
    await sync.fetch(ALICE, 'countries');
    await database.insert(pool, 'XX', 'Unreported');
    expect(await sync.audit({ repair: true })).toHaveLength(1);
    expect(await revisionOf(sync, 'countries')).toBe(before + 1);
    await database.close();
  });
});

describe('SQLite', () => {
  it('does not announce what another transaction on the connection has not committed', async () => {
    const database = await sqlite((path) => new DatabaseSync(path))();
    const db = await new Promise<SqliteDatabase>((resolve) => {
      void database.store.transaction!((tx) => resolve(tx));
    });
    const sync = build(database.store, database);
    const box = new Inbox();
    sync.connect(ALICE, box.send);
    await box.next('ready');
    db.exec('BEGIN');
    void sync.bump('countries', { tx: db });
    expect(await box.silence(80)).toEqual([]);
    db.exec('ROLLBACK');
    expect(await box.silence(80)).toEqual([]);
    db.exec('BEGIN');
    void sync.bump('countries', { tx: db });
    expect(() => database.store.rotateEpoch()).toThrow(/part of a transaction/);
    db.exec('COMMIT');
    await box.next('changed');
    for (const connection of sync.connections) connection.close();
    database.close();
  });

  it('repairs something after a transaction that is open on the connection', async () => {
    const db = new DatabaseSync(':memory:');
    const store = new SqliteVersionStore(db);
    store.createTables();
    db.exec('BEGIN');
    const repairing = store.bumpAlone([{ partition: '*', dataset: 'countries' }]);
    await wait(30);
    db.exec('ROLLBACK');
    await repairing;
    // Nothing is open now, but something is as soon as it is the turn of the repair.
    const another = store.bumpAlone([{ partition: '*', dataset: 'countries' }]);
    db.exec('BEGIN');
    await wait(30);
    db.exec('ROLLBACK');
    await another;
    expect((await store.read(new Set(['*']))).revision('countries', null)).toBe(2);
    db.close();
  });

  it('does not deliver it either', async () => {
    const database = await sqlite((path) => new DatabaseSync(path))();
    const db = await new Promise<SqliteDatabase>((resolve) => {
      void database.store.transaction!((tx) => resolve(tx));
    });
    const sync = build(database.store, database);
    sync.dataset('slow', async () => wait(20).then(() => 1));
    // The version is read, and then the loader waits for its turn.
    const single = create({ store: database.store, maxConcurrentLoads: 1 })
      .dataset('slow', async () => wait(20).then(() => 1))
      .dataset('countries', () => database.countries());
    void single.fetch(ALICE, 'slow');
    const loading = single.fetch(ALICE, 'countries');
    await wait(5);
    db.exec('BEGIN');
    database.insert(db, 'XX', 'never committed');
    await wait(60);
    db.exec('ROLLBACK');
    expect((await loading)!.data).toBe('[]');
    database.close();
  });

  it('refuses asynchronous transactions, and rolls them back', async () => {
    const database = await sqlite((path) => new DatabaseSync(path))();
    const sync = build(database.store, database);
    expect(() =>
      sync.transaction(async (tx) => {
        database.insert(tx, 'XX', 'Nowhere');
        await wait(1);
        throw new Error('too late to matter');
      }),
    ).toThrow(/must not be asynchronous/);
    await wait(5);
    expect(database.countries()).toEqual([]);
    database.close();
  });

  it('recognizes transactions of a database that cannot tell', async () => {
    const real = new DatabaseSync(':memory:');
    // Before Node.js 22.16, there was no property to ask.
    const old: SqliteDatabase = {
      exec: (sql) => real.exec(sql),
      prepare: (sql) => real.prepare(sql) as never,
    };
    const store = new SqliteVersionStore(old);
    store.createTables();
    const key = { partition: '*', dataset: 'd' };
    expect(() => store.bump([key], old)).toThrow(/committed together/);
    store.transaction((tx) => store.bump([key], tx));
    expect((await store.read(new Set(['*']))).revision('d', null)).toBe(1);
  });
});

describe.skipIf(!POSTGRES_URL)('PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof postgres>>;
  let sync: ReturnType<typeof buildPostgres>;
  beforeAll(async () => {
    database = await postgres();
    sync = buildPostgres(database);
  });
  afterAll(() => database.close());
  const transaction = <T>(work: (tx: pg.PoolClient) => Promise<T> | T) =>
    sync.transaction(work) as Promise<T>;

  it('commits changes at the same time in the order of their revisions', async () => {
    const before = await revisionOf(sync, 'countries');
    await Promise.all(
      Array.from({ length: 60 }, () =>
        transaction(async (tx) => sync.bump(['departments', 'countries'], { tx })),
      ),
    );
    expect(await revisionOf(sync, 'countries')).toBe(before + 60);
  });

  it('keeps reference data from changing under an operation', async () => {
    const versions = await sync.versions(ALICE);
    const order: string[] = [];
    let finish!: () => void;
    const working = new Promise<void>((resolve) => (finish = resolve));
    let checked!: () => void;
    const isChecked = new Promise<void>((resolve) => (checked = resolve));
    const operation = transaction(async (tx) => {
      await sync.requireCurrent(ALICE, versions, { datasets: ['countries'], tx });
      checked();
      await working;
      order.push('operation');
    });
    await isChecked;
    const change = transaction(async (tx) => {
      await sync.bump('countries', { tx });
      order.push('change');
    });
    await wait(100);
    expect(order).toEqual([]);
    finish();
    await Promise.all([operation, change]);
    expect(order).toEqual(['operation', 'change']);
  });

  it('makes an operation wait for a change, and refuses it then', async () => {
    const versions = await sync.versions(ALICE);
    let commit!: () => void;
    const thinking = new Promise<void>((resolve) => (commit = resolve));
    let isDone = false;
    const change = transaction(async (tx) => {
      await sync.bump('countries', { tx });
      await thinking;
    });
    await wait(50);
    const operation = transaction(async (tx) =>
      sync.requireCurrent(ALICE, versions, { datasets: ['countries'], tx }),
    ).finally(() => (isDone = true));
    operation.catch(() => undefined);
    await wait(100);
    expect(isDone).toBe(false);
    commit();
    await change;
    await expect(operation).rejects.toThrow(StaleReferenceError);
  });

  it('locks in the same order for checks and changes', async () => {
    // Names that JavaScript, code points and a linguistic collation sort differently.
    const names = ['accountTypes', 'accounts', 'Zones', 'areas', '\uffee', '\u{1f600}'];
    const many = create<PostgresQueryable>({ store: database.store });
    for (const name of names) many.dataset(name, () => []);
    const work = async (isChange: boolean) => {
      for (let round = 0; round < 15; round += 1) {
        await many.transaction(async (tx) => {
          if (isChange) return many.bump(names, { tx });
          await Promise.resolve(many.requireCurrent(ALICE, {}, { datasets: names, tx })).catch(
            (error: unknown) => {
              if (!(error instanceof StaleReferenceError)) throw error;
            },
          );
        });
      }
    };
    // PostgreSQL would cancel one of two transactions that wait for each other.
    await Promise.all(Array.from({ length: 6 }, (_, index) => work(index % 2 === 0)));
    for (const name of names) expect(await revisionOf(many, name)).toBe(45);
  });

  it('notices a transaction that has failed although nobody says so', async () => {
    const before = await revisionOf(sync, 'countries');
    const swallowed = transaction(async (tx) => {
      await sync.bump('countries', { tx });
      await tx.query('SELECT 1 / 0').catch(() => undefined);
    });
    await expect(swallowed).rejects.toThrow(/was rolled back/);
    expect(await revisionOf(sync, 'countries')).toBe(before);
    // The connection went back to the pool in a usable state.
    await transaction(async (tx) => sync.bump('countries', { tx }));
  });

  it('locks in the same order while rows are still missing', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (let round = 0; round < 25; round += 1) {
      const many = create<PostgresQueryable>({ store: database.store });
      const datasets = names.map((name) => `${name}${round}`);
      for (const name of datasets) many.dataset(name, () => []);
      // Only one of them has ever changed.
      await many.transaction((tx) => many.bump(datasets[0]!, { tx }));
      const check = () =>
        many.transaction((tx) =>
          Promise.resolve(many.requireCurrent(ALICE, {}, { datasets, tx })).catch(
            (error: unknown) => {
              if (!(error instanceof StaleReferenceError)) throw error;
            },
          ),
        );
      const change = () => many.transaction((tx) => many.bump(datasets, { tx }));
      await Promise.all([check(), change(), check(), change()]);
      expect(await revisionOf(many, datasets[0]!)).toBe(3);
      expect(await revisionOf(many, datasets[5]!)).toBe(2);
    }
  });

  it('survives the loss of the connection in the middle of a transaction', async () => {
    const before = await revisionOf(sync, 'countries');
    for (const isIdle of [true, false]) {
      const lost = transaction(async (tx) => {
        await sync.bump('countries', { tx });
        const { rows } = await tx.query('SELECT pg_backend_pid() AS pid');
        const running = isIdle ? wait(50) : tx.query('SELECT pg_sleep(5)');
        // It may fail before anybody waits for it.
        running.catch(() => undefined);
        await database.pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        await running;
      });
      await expect(lost).rejects.toThrow();
    }
    expect(await revisionOf(sync, 'countries')).toBe(before);
    await transaction(async (tx) => sync.bump('countries', { tx }));
  });

  it('notices what nobody has waited for', async () => {
    const versions = await sync.versions(ALICE);
    const forgotten = transaction(async (tx) => {
      await database.insert(tx, 'FORGOTTEN', 'x');
      void sync.bump('countries', { tx });
    });
    await expect(forgotten).rejects.toThrow(/without "await"/);
    expect(await sync.versions(ALICE)).toEqual(versions);
    expect(await database.countries()).not.toContain('x');
    // With a transaction of your own, the version is still part of it.
    const client = await database.pool.connect();
    await client.query('BEGIN');
    const bumping = Promise.resolve(sync.bump('countries', { tx: client })).catch(() => undefined);
    await client.query('ROLLBACK');
    await bumping;
    client.release();
    expect(await sync.versions(ALICE)).toEqual(versions);
  });

  it('leaves nothing behind that would run in the transaction of somebody else', async () => {
    const small = new pg.Pool({ ...database.pool.options, max: 1 });
    const single = build(new PostgresVersionStore(small), database).dataset('late', () => 1);
    const failing = single.transaction(async (tx) => {
      const datasets = ['late', 'countries', 'departments'];
      await Promise.all([
        single.requireCurrent(ALICE, {}, { datasets, tx }),
        Promise.reject(new Error('not valid')),
      ]);
    });
    await expect(failing).rejects.toThrow('not valid');
    const { rows } = await small.query(
      "SELECT count(*) AS n FROM synclith_versions WHERE dataset = 'late'",
    );
    await wait(30);
    expect(Number(rows[0].n)).toBe(0);
    const after = await small.query(
      "SELECT count(*) AS n FROM synclith_versions WHERE dataset = 'late'",
    );
    expect(Number(after.rows[0].n)).toBe(0);
    await small.end();
  });

  it('needs a pool, and notices if it gets a client with a transaction', async () => {
    const client = await database.pool.connect();
    const single = build(
      new PostgresVersionStore({ query: (text, values) => client.query(text, values) }),
      database,
    );
    await client.query('BEGIN');
    await single.bump('countries', { tx: { query: (...query) => client.query(...query) } });
    await expect(single.versions(ALICE)).rejects.toThrow(/needs a pool/);
    await client.query('ROLLBACK');
    client.release();
  });

  it('leaves tables alone that migrations have created', async () => {
    const { pool } = database;
    const { rows } = await pool.query('SELECT current_schema() AS schema');
    const role = `role_${rows[0].schema}`;
    await pool.query(`CREATE ROLE ${role}; GRANT USAGE ON SCHEMA ${rows[0].schema} TO ${role};
GRANT SELECT, INSERT, UPDATE ON synclith_versions, synclith_meta TO ${role}`);
    const restricted = new pg.Pool({ ...pool.options, max: 1 });
    try {
      await restricted.query(`SET ROLE ${role}`);
      await expect(restricted.query('CREATE TABLE x (y int)')).rejects.toThrow(/permission/);
      await new PostgresVersionStore(restricted).createTables();
    } finally {
      await restricted.end();
      await pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  it('gives triggers names of their own, however long the name of the table is', async () => {
    const names = ['справочник_подразделений_компании', 'таблица', 'a'.repeat(60)].map((table) => {
      const statements = postgresTriggers({ table, dataset: 'd', partitionColumn: 'org' });
      return statements.flatMap((sql) => /^CREATE TRIGGER "([^"]+)"/.exec(sql)?.[1] ?? []);
    });
    for (const four of names) {
      const stored = four.map((name) => Buffer.from(name).subarray(0, 63).toString());
      expect(new Set(stored).size).toBe(4);
      expect(stored).toEqual(four);
    }
  });

  it('works with libraries that return plain rows', async () => {
    const before = await revisionOf(sync, 'countries');
    const client = await database.pool.connect();
    const tx = {
      query: async (text: string, values?: unknown[]) =>
        (await client.query(text, values)).rows as unknown[],
    };
    await client.query('BEGIN');
    await sync.bump('countries', { tx });
    const claimed = await sync.versions(ALICE);
    await expect(
      Promise.resolve(sync.requireCurrent(ALICE, claimed, { datasets: ['countries'], tx })),
    ).rejects.toThrow(StaleReferenceError);
    await client.query('COMMIT');
    client.release();
    expect(await revisionOf(sync, 'countries')).toBe(before + 1);
  });

  it('counts changes made by others with triggers', async () => {
    const { pool } = database;
    await pool.query('CREATE TABLE "Units" (id int, org_id text)');
    for (const statement of [
      ...postgresTriggers({ table: 'countries', dataset: 'countries' }),
      ...postgresTriggers({ table: 'Units', dataset: 'departments', partitionColumn: 'org_id' }),
      // Applying a migration twice does not count twice.
      ...postgresTriggers({ table: 'countries', dataset: 'countries' }),
    ]) {
      await pool.query(statement);
    }
    const start = [
      await revisionOf(sync, 'countries'),
      await revisionOf(sync, 'departments', ALICE),
      await revisionOf(sync, 'departments', EVE),
    ] as const;
    const expected = async (sql: string, ...changes: number[]) => {
      await pool.query(sql);
      const now = [
        await revisionOf(sync, 'countries'),
        await revisionOf(sync, 'departments', ALICE),
        await revisionOf(sync, 'departments', EVE),
      ];
      expect(now, sql).toEqual(start.map((revision, index) => revision + changes[index]!));
    };
    await expected("INSERT INTO countries VALUES ('KZ', 'a'), ('DE', 'b')", 1, 0, 0);
    await expected(`INSERT INTO "Units" VALUES (1, 'acme'), (2, 'acme')`, 1, 1, 0);
    await expected(`UPDATE "Units" SET org_id = 'globex' WHERE id = 2`, 1, 2, 1);
    await expected(`DELETE FROM "Units" WHERE org_id = 'globex'`, 1, 2, 2);
    await expected('TRUNCATE "Units"', 1, 3, 3);
    await expected(`INSERT INTO "Units" VALUES (9, NULL), (10, 'acme')`, 1, 5, 4);
    await expected('BEGIN; DELETE FROM countries; ROLLBACK', 1, 5, 4);
  });
});
