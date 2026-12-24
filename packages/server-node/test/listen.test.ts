import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import { listen } from '../src/listen.js';
import type { PostgresClient, PostgresStoreOptions } from '../src/postgres.js';
import { postgresTriggers, PostgresVersionStore } from '../src/postgres.js';
import type { User } from './helpers.js';
import { ALICE, build as create, Inbox, wait } from './helpers.js';

const POSTGRES_URL = process.env['SYNCLITH_TEST_POSTGRES_URL'];

const counter = (sync: SynclithServer<User>, name: string) => sync.metrics.snapshot()[name] ?? 0;
const until = (condition: () => unknown) =>
  vi.waitFor(async () => expect(await condition()).toBe(true), { timeout: 5000, interval: 5 });

/**
 * A pool of `pg` and the client that listens, as far as that is concerned. Signals of the pool reach
 * the client unless it is deaf. What the client sends itself does not count, see PgBouncer.
 */
class FakeClient extends EventEmitter {
  readonly checks: unknown[] = [];
  readonly statements: string[] = [];
  readonly released: unknown[] = [];
  isDeaf = false;
  hangs = false;

  query(text: string): Promise<{ rows: unknown[] }> {
    this.statements.push(text);
    if (this.hangs) return new Promise(() => undefined);
    return Promise.resolve({ rows: [] });
  }

  /** What another connection of the pool does. */
  readonly poolQuery = async (_text: string, [channel]: unknown[] = []) => {
    this.checks.push(channel);
    if (!this.isDeaf) queueMicrotask(() => this.emit('notification', { channel }));
    return { rows: [] };
  };

  /** As in `pg-pool`: the second time, the client may belong to somebody else. */
  release(error?: unknown): void {
    if (this.released.length > 0)
      throw new Error('Release called on client which has already been released');
    this.released.push(error);
  }
}

describe('listen', () => {
  afterEach(() => void vi.useRealTimers());

  const start = (client: FakeClient | Promise<FakeClient>) => {
    vi.useFakeTimers();
    const ending = new AbortController();
    const onChange = vi.fn();
    const pool = {
      connect: () => Promise.resolve(client) as unknown as Promise<PostgresClient>,
      query: async (text: string, values?: unknown[]) => (await client).poolQuery(text, values),
    };
    const running = listen(pool, 'versions', onChange, ending.signal);
    running.catch(() => undefined);
    return { ending, onChange, running };
  };

  it('begins with a look, and looks again after every signal', async () => {
    const client = new FakeClient();
    const { ending, onChange, running } = start(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.statements.slice(0, 1)).toEqual(['LISTEN "versions"']);
    expect(onChange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    client.emit('notification', { channel: 'versions' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledTimes(2);
    // Whatever comes in quick succession is one signal more, and it is not lost.
    for (let index = 0; index < 50; index += 1) {
      client.emit('notification', { channel: 'versions' });
    }
    await vi.advanceTimersByTimeAsync(99);
    expect(onChange).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(onChange).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onChange).toHaveBeenCalledTimes(3);
    ending.abort();
    await running;
    // It must not go back to the pool.
    expect(client.released).toEqual([true]);
    // And nothing goes on behind the scenes.
    const checks = client.checks.length;
    client.emit('notification', { channel: 'versions' });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(client.checks).toHaveLength(checks);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks a silent connection, and wakes up nobody with that', async () => {
    const client = new FakeClient();
    const { ending, onChange, running } = start(client);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(client.checks).toHaveLength(4);
    expect(onChange).toHaveBeenCalledTimes(1);
    // A signal that arrives before the answer to a check still counts.
    client.isDeaf = true;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(client.checks).toHaveLength(5);
    client.emit('notification', { channel: 'versions' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    client.emit('notification', { channel: client.checks[0] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledTimes(2);
    ending.abort();
    await running;
  });

  it('notices a pooler that swallows signals', async () => {
    const client = new FakeClient();
    client.isDeaf = true;
    const { onChange, running } = start(client);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(running).rejects.toThrow(/PgBouncer/);
    expect(onChange).not.toHaveBeenCalled();
    expect(client.released).toEqual([true]);
  });

  it('gives up on a database that does not answer', async () => {
    const client = new FakeClient();
    client.hangs = true;
    const { running } = start(client);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(running).rejects.toThrow('PostgreSQL does not answer');
    expect(client.released).toEqual([true]);
  });

  it('gives the connection back at once when it is no longer needed', async () => {
    const client = new FakeClient();
    client.hangs = true;
    const { ending, onChange, running } = start(client);
    await vi.advanceTimersByTimeAsync(10);
    ending.abort();
    await running;
    expect(client.released).toEqual([true]);
    expect(onChange).not.toHaveBeenCalled();
    // Also a connection that arrives only afterwards.
    let arrive!: (late: FakeClient) => void;
    const second = start(new Promise((resolve) => (arrive = resolve)));
    second.ending.abort();
    await second.running;
    const late = new FakeClient();
    arrive(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.released).toEqual([undefined]);
    // Once, however long it takes. After that, it belongs to somebody else.
    const third = start(new Promise((resolve) => (arrive = resolve)));
    third.ending.abort();
    await third.running;
    await vi.advanceTimersByTimeAsync(30_000);
    const later = new FakeClient();
    arrive(later);
    await vi.advanceTimersByTimeAsync(0);
    expect(later.released).toEqual([undefined]);
    // A hanging query that fails in the end is nobody's concern any more.
    client.emit('error', new Error('terminated'));
  });

  it('returns a client that comes too late to the pool', async () => {
    let arrive!: (client: FakeClient) => void;
    const { running } = start(new Promise((resolve) => (arrive = resolve)));
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(running).rejects.toThrow(/No connection to PostgreSQL is free/);
    const client = new FakeClient();
    arrive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.released).toEqual([undefined]);
    expect(client.statements).toEqual([]);
  });

  it.each(['error', 'end'])('ends with the connection, on "%s", and only once', async (event) => {
    const client = new FakeClient();
    const { running } = start(client);
    await vi.advanceTimersByTimeAsync(500);
    const [problem] = event === 'error' ? [new Error('terminated by the administrator')] : [];
    client.emit(event, problem);
    await expect(running).rejects.toThrow(event === 'error' ? 'administrator' : 'was closed');
    // An error that nobody listens to would end the process.
    expect(() => client.emit('error', new Error('while closing'))).not.toThrow();
  });
});

describe.skipIf(!POSTGRES_URL)('signals of PostgreSQL', () => {
  const schema = `listen_${randomBytes(6).toString('hex')}`;
  // Channels belong to a database and not to a schema. Tests that run at the same moment would wake
  // each other up, which is harmless and yet makes counting difficult.
  const prefix = `${schema}_`;
  const pools: pg.Pool[] = [];
  const syncs: SynclithServer<User>[] = [];
  let admin: pg.Client;

  const connect = (options: pg.PoolConfig = {}) => {
    const pool = new pg.Pool({
      connectionString: POSTGRES_URL!,
      options: `-csearch_path=${schema}`,
      application_name: schema,
      ...options,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return pool;
  };
  const build = async (pool = connect(), options: PostgresStoreOptions = {}) => {
    const store = new PostgresVersionStore(pool, { notify: true, prefix, ...options });
    await store.createTables();
    // Polls are so rare that only a signal can bring the news.
    const sync = create({ store, pollIntervalMs: 60_000 }).dataset('countries', () => []);
    syncs.push(sync);
    return sync;
  };
  const visit = async (sync: SynclithServer<User>) => {
    const box = new Inbox();
    const connection = sync.connect(ALICE, box.send);
    await box.next('ready');
    // The first look as well. It would find a change without any signal.
    await until(() => counter(sync, 'signals') >= 1 && counter(sync, 'polls') >= 1);
    return { box, connection };
  };
  /** Commits a change as another process would. Returns the new version. */
  const bump = async (sync: SynclithServer<User>) => {
    await sync.store.transaction!((tx) =>
      sync.store.bump([{ partition: '*', dataset: 'countries' }], tx),
    );
    return (await sync.versions(ALICE))['countries']!;
  };
  const listeners = async () =>
    (
      await admin.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND query LIKE 'LISTEN%'`,
        [schema],
      )
    ).rows.map(({ pid }) => pid);

  beforeAll(async () => {
    admin = new pg.Client(POSTGRES_URL);
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
  });
  afterEach(async () => {
    for (const sync of syncs.splice(0)) for (const item of sync.connections) item.close();
    await until(async () => (await listeners()).length === 0);
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it('announce a commit elsewhere at once', async () => {
    const [reading, writing] = [await build(), await build()];
    const { box } = await visit(reading);
    for (let index = 0; index < 3; index += 1) {
      const countries = await bump(writing);
      expect(await box.next('changed')).toMatchObject({ versions: { countries } });
    }
    expect(counter(reading, 'listen_failures')).toBe(0);
  });

  it('announce new epochs, permissions and repairs', async () => {
    const [reading, writing] = [await build(), await build()];
    const { box } = await visit(reading);
    await writing.store.rotateEpoch();
    expect((await box.next('changed')).versions).toEqual(await writing.versions(ALICE));
    await writing.store.transaction!((tx) =>
      writing.store.bump([{ partition: '@acme:alice', dataset: '' }], tx),
    );
    await box.next('manifest');
    await writing.store.bumpAlone!([{ partition: '*', dataset: 'countries' }]);
    expect((await box.next('changed')).versions).toEqual(await writing.versions(ALICE));
  });

  it('do not announce what is rolled back', async () => {
    const [reading, writing] = [await build(), await build()];
    const { box } = await visit(reading);
    const before = counter(reading, 'signals');
    const failing = writing.store.transaction!(async (tx) => {
      await writing.store.bump([{ partition: '*', dataset: 'countries' }], tx);
      throw new Error('changed my mind');
    });
    await expect(failing).rejects.toThrow('changed my mind');
    expect(await box.silence()).toEqual([]);
    expect(counter(reading, 'signals')).toBe(before);
  });

  it.each([undefined, 'org_id'])('come from triggers as well, by %s', async (partitionColumn) => {
    const sync = await build();
    const table = `rows_${partitionColumn ?? 'any'}`;
    const store = { notify: true, prefix };
    await pools[0]!.query(`CREATE TABLE ${table} (org_id text)`);
    for (const statement of postgresTriggers({
      table,
      dataset: 'countries',
      store,
      ...(partitionColumn ? { partitionColumn } : {}),
    })) {
      await pools[0]!.query(statement);
    }
    const { box } = await visit(sync);
    await connect().query(`INSERT INTO ${table} VALUES (NULL)`);
    expect(Object.keys((await box.next('changed')).versions)).toEqual(['countries']);
  });

  it('are missed while the connection is lost, but not what they stand for', async () => {
    const [reading, writing] = [await build(), await build()];
    const { box } = await visit(reading);
    for (const pid of await listeners())
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await until(() => counter(reading, 'listen_failures') === 1);
    // Nobody hears of this one. It is found when listening begins again.
    let countries = await bump(writing);
    expect(await box.next('changed')).toMatchObject({ versions: { countries } });
    countries = await bump(writing);
    expect(await box.next('changed')).toMatchObject({ versions: { countries } });
    expect(counter(reading, 'listen_failures')).toBe(1);
  });

  it('take one connection, and give it back when everybody has left', async () => {
    const pool = connect({ max: 2 });
    const sync = await build(pool);
    for (const moment of [0, 1, 3, 10, 30]) {
      const connection = sync.connect(ALICE, new Inbox().send);
      await wait(moment);
      connection.close();
    }
    const { box, connection } = await visit(sync);
    expect(await listeners()).toHaveLength(1);
    const countries = await bump(sync);
    expect(await box.next('changed')).toMatchObject({ versions: { countries } });
    connection.close();
    await until(async () => (await listeners()).length === 0);
    // Both places can be used again.
    const clients = await Promise.all([pool.connect(), pool.connect()]);
    for (const client of clients) client.release();
  });

  it('answer a burst of commits with a few polls', async () => {
    const [reading, writing] = [await build(), await build()];
    const { box } = await visit(reading);
    const [polls, beganAt] = [counter(reading, 'polls'), performance.now()];
    let last = '';
    for (let index = 0; index < 150; index += 1) last = await bump(writing);
    while ((await box.next('changed')).versions['countries'] !== last);
    const elapsed = performance.now() - beganAt;
    expect(counter(reading, 'polls') - polls).toBeLessThanOrEqual(elapsed / 100 + 3);
  });

  it('do not exist unless they are asked for', async () => {
    const pool = connect();
    const query = vi.spyOn(pg.Client.prototype, 'query');
    const sync = await build(pool, { notify: false });
    sync.connect(ALICE, new Inbox().send);
    await bump(sync);
    await sync.rotateEpoch();
    await wait(50);
    const statements = query.mock.calls.map(([statement]) => String(statement)).join('\n');
    query.mockRestore();
    expect(statements).toContain('INSERT INTO');
    expect(statements).not.toMatch(/notify|listen /i);
    expect(postgresTriggers({ table: 't', dataset: 'd' }).join('\n')).not.toContain('notify');
    expect(sync.store.listen).toBeUndefined();
  });

  it('allow the names of channels that PostgreSQL allows', () => {
    const store = (length: number) =>
      new PostgresVersionStore(connect(), { notify: true, prefix: 'x'.repeat(length - 8) });
    expect(() => store(63)).not.toThrow();
    expect(() => store(64)).toThrow(/63 bytes/);
  });

  it('need a pool that can spare a connection', () => {
    const query = async () => ({ rows: [] });
    expect(() => new PostgresVersionStore({ query }, { notify: true })).toThrow(/connect\(\)/);
    expect(() => new PostgresVersionStore(connect({ max: 1 }), { notify: true })).toThrow(/only/);
  });
});
