import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasChanged } from '../src/audit.js';
import type { SynclithServer } from '../src/core.js';
import type { VersionStore } from '../src/store.js';
import { MemoryVersionStore } from '../src/store.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build, EVE, Inbox, wait } from './helpers.js';

/** Data that can be changed without telling anybody. */
class Table {
  rows: unknown[];
  loads = 0;

  constructor(...rows: unknown[]) {
    this.rows = rows;
  }

  readonly load = () => {
    this.loads += 1;
    return [...this.rows];
  };
}

const counter = (sync: SynclithServer<User>, name: string) => sync.metrics.snapshot()[name] ?? 0;
const data = async (sync: SynclithServer<User>, who: User, name: string) =>
  JSON.parse((await sync.fetch(who, name))!.data) as unknown;
const until = (condition: () => boolean) =>
  vi.waitFor(() => expect(condition()).toBe(true), { timeout: 5000, interval: 5 });
/** Lets time pass while `setTimeout` is faked, until something is done. */
async function finish<T>(work: Promise<T>): Promise<T> {
  let isDone = false;
  const done = () => void (isDone = true);
  work.then(done, done);
  for (let turn = 0; !isDone && turn < 1000; turn += 1) {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(isDone).toBe(true);
  return work;
}
const view = (dataset: string) => ({ dataset, partition: null, scope: null });

// At the same time, because an audit waits for a second before it calls something a change.
describe.concurrent('audit', () => {
  it('finds a change that nobody has reported', async () => {
    const [onEvent, onError] = [vi.fn(), vi.fn()];
    const table = new Table('KZ');
    const sync = build({ onEvent, onError }).dataset('countries', table.load);
    expect(await data(sync, ALICE, 'countries')).toEqual(['KZ']);
    expect(await sync.audit()).toEqual([]);

    table.rows.push('DE');
    expect(await sync.audit()).toEqual([view('countries')]);
    const details = { amount: 1, dataset: 'countries', partition: null };
    expect(onEvent).toHaveBeenCalledWith('unreported_changes', details);
    expect(counter(sync, 'audits')).toBe(2);
    expect(counter(sync, 'audits_inconclusive')).toBe(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('without bump()') as string }),
      expect.stringContaining('"countries" has changed, but its version has not'),
    );
  });

  it('is silent about a change that was reported', async () => {
    const table = new Table('KZ');
    const sync = build().dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    table.rows.push('DE');
    void sync.bump('countries');
    // The version in memory is outdated, so there is nothing to compare it with.
    expect(await sync.audit()).toEqual([]);
    expect(table.loads).toBe(1);
    expect(await data(sync, ALICE, 'countries')).toEqual(['KZ', 'DE']);
    expect(await sync.audit()).toEqual([]);
  });

  it('changes nothing by itself', async () => {
    const table = new Table('KZ');
    const sync = build().dataset('countries', table.load);
    const before = await sync.fetch(ALICE, 'countries');
    table.rows.push('DE');
    expect(await sync.audit()).toHaveLength(1);
    // The same version must never stand for two different contents.
    expect(await sync.fetch(BOB, 'countries')).toEqual(before);
    // Clients still have outdated data, so it is still worth reporting.
    expect(await sync.audit()).toHaveLength(1);
  });

  it('creates a new version if it is to repair, but only once', async () => {
    const table = new Table('KZ');
    const sync = build().dataset('countries', table.load);
    const known = await sync.versions(ALICE);
    await sync.fetch(ALICE, 'countries');
    table.rows.push('DE');
    expect(await sync.audit({ repair: true })).toEqual([view('countries')]);
    expect(JSON.parse(await sync.sync(ALICE, known))).toMatchObject({
      changed: { countries: { data: ['KZ', 'DE'] } },
    });
    const repaired = await sync.versions(ALICE);
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect(await sync.versions(ALICE)).toEqual(repaired);
  });

  it('repairs something once, even if two do it at the same moment', async () => {
    const table = new Table('KZ');
    const sync = build().dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    table.rows.push('DE');
    const audits = [sync.audit({ repair: true }), sync.audit({ repair: true })];
    expect(await Promise.all(audits)).toEqual([[view('countries')], []]);
    expect((await sync.versions(ALICE))['countries']).toMatch(/\.1$/);
  });

  it('covers every view, and repairs only the partition concerned', async () => {
    const names: Record<string, string[]> = { acme: ['Finance'], globex: ['Finance'] };
    const sync = build().dataset('departments', {
      partition: ({ org }) => org,
      scope: ({ role }) => role,
      load: ({ partition, scope }) => [scope, ...names[partition!]!],
    });
    for (const who of [ALICE, BOB, EVE]) await sync.fetch(who, 'departments');
    const globex = await sync.versions(EVE);
    names['acme']!.push('Legal');
    expect(await sync.audit({ repair: true })).toEqual([
      { dataset: 'departments', partition: 'acme', scope: 'manager' },
      { dataset: 'departments', partition: 'acme', scope: 'clerk' },
    ]);
    // One new version, although two views have changed.
    expect((await sync.versions(ALICE))['departments']).toMatch(/\.1$/);
    expect(await sync.versions(EVE)).toEqual(globex);
  });

  it('does not take another order for a change', async () => {
    const onError = vi.fn();
    const table = new Table({ code: 'KZ', tags: [1, 2] }, { code: 'DE', tags: [] });
    const sync = build({ onError }).dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    table.rows = [
      { tags: [], code: 'DE' },
      { tags: [2, 1], code: 'KZ' },
    ];
    const version = await sync.versions(ALICE);
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect(await sync.versions(ALICE)).toEqual(version);
    expect(counter(sync, 'unreported_changes')).toBe(0);
    expect(counter(sync, 'audits_inconclusive')).toBe(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      '"countries" cannot be audited',
    );
  });

  it.each([
    ['milliseconds', () => new Date().toISOString()],
    ['seconds', () => Math.floor(Date.now() / 1000)],
  ])('does not repair data forever that contains the time in %s', async (_unit, now) => {
    const sync = build().dataset('clock', () => ({ generated: now() }));
    await sync.fetch(ALICE, 'clock');
    const version = await sync.versions(ALICE);
    await wait(1000);
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect(await sync.versions(ALICE)).toEqual(version);
    expect(counter(sync, 'unreported_changes')).toBe(0);
    expect(counter(sync, 'audits_inconclusive')).toBe(1);
  });

  it('does not repair a loader forever that never returns the same', async () => {
    let number = 0;
    const sync = build().dataset('clock', () => ({ generated: (number += 1) }));
    await sync.fetch(ALICE, 'clock');
    const version = await sync.versions(ALICE);
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect(await sync.versions(ALICE)).toEqual(version);
    expect(counter(sync, 'audits_inconclusive')).toBe(1);
  });

  it.each([2, 3])('is not alarmed by a change reported meanwhile, during call %i', async (call) => {
    const table = new Table('KZ');
    const sync = build().dataset('countries', () => {
      // Data and version are committed right before the loader reads.
      if (table.loads + 1 === call) {
        table.rows.push('DE');
        void sync.bump('countries');
      }
      return table.load();
    });
    await sync.fetch(ALICE, 'countries');
    if (call === 3) table.rows.push('FR');
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect((await sync.versions(ALICE))['countries']).toMatch(/\.1$/);
    expect(counter(sync, 'unreported_changes')).toBe(0);
    expect(counter(sync, 'audits_inconclusive')).toBe(0);
  });

  it('does not blame a dataset that was registered again meanwhile', async () => {
    const table = new Table('KZ');
    const sync = build();
    sync.dataset('countries', () => {
      if (table.loads === 2) {
        sync.unregister('countries');
        sync.dataset('countries', () => ['other']);
      }
      return table.load();
    });
    await sync.fetch(ALICE, 'countries');
    table.rows.push('DE');
    expect(await sync.audit({ repair: true })).toEqual([]);
    expect((await sync.versions(ALICE))['countries']).toMatch(/\.0$/);
  });

  it('does not load a dataset that was withdrawn before its turn', async () => {
    const table = new Table('KZ');
    const sync = build();
    sync
      .dataset('first', () => {
        if (table.loads === 1) sync.unregister('second');
        return [];
      })
      .dataset('second', table.load);
    await sync.fetch(ALICE, 'first');
    await sync.fetch(ALICE, 'second');
    expect(await sync.audit()).toEqual([]);
    expect(table.loads).toBe(1);
  });

  it('gives loaders something they may change', async () => {
    const sync = build().dataset('limits', {
      scope: () => ({ seen: 0 }),
      load: ({ scope }) => (scope as { seen: number }).seen++,
    });
    expect(await data(sync, ALICE, 'limits')).toBe(0);
    expect(await sync.audit()).toEqual([]);
    expect(counter(sync, 'audits')).toBe(1);
    expect(counter(sync, 'audits_inconclusive')).toBe(0);
  });

  it('refuses to repair if the store cannot', async () => {
    // What the interface asks for, and nothing else.
    const memory = new MemoryVersionStore();
    const store: VersionStore = {
      read: (partitions) => memory.read(partitions),
      readLocked: (partitions, datasets) => memory.readLocked(partitions, datasets),
      bump: (keys) => memory.bump(keys),
      rotateEpoch: () => memory.rotateEpoch(),
    };
    expect(() => build({ store, auditIntervalMs: 60_000, auditRepair: true })).toThrow(/bumpAlone/);
    const sync = build({ store, auditIntervalMs: 60_000 });
    expect(await sync.audit()).toEqual([]);
    await expect(sync.audit({ repair: true })).rejects.toThrow(/bumpAlone/);
  });

  it('goes on when a loader fails', async () => {
    let isBroken = false;
    const table = new Table('KZ');
    const sync = build()
      .dataset('flaky', () => {
        if (isBroken) throw new Error('the database is gone');
        return [];
      })
      .dataset('countries', table.load);
    await sync.sync(ALICE, { flaky: null, countries: null });
    isBroken = true;
    table.rows.push('DE');
    expect(await sync.audit()).toEqual([view('countries')]);
    expect(counter(sync, 'load_failures')).toBe(1);
    // It is still delivered from memory.
    expect(await data(sync, ALICE, 'flaky')).toEqual([]);
  });

  it('does not count as use of the cache', async () => {
    const tables = { a: new Table(), b: new Table(), c: new Table() };
    const sync = build({ payloadCacheSize: 2 });
    for (const [name, { load }] of Object.entries(tables)) sync.dataset(name, load);
    await sync.fetch(ALICE, 'a');
    await sync.fetch(ALICE, 'b');
    await sync.audit();
    expect(counter(sync, 'payload_cache_hits')).toBe(0);
    await sync.fetch(ALICE, 'c');
    // "a" had to make room, and "b" had not.
    await sync.fetch(ALICE, 'b');
    expect([tables.a.loads, tables.b.loads]).toEqual([2, 2]);
    await sync.fetch(ALICE, 'a');
    expect(tables.a.loads).toBe(3);
  });

  it('needs the payloads in memory', async () => {
    const options = { payloadCacheSize: 0 };
    expect(() => build({ ...options, auditIntervalMs: 60_000 })).toThrow(/payloadCacheSize/);
    await expect(build(options).audit()).rejects.toThrow(/payloadCacheSize/);
    expect(() => build({ auditIntervalMs: -1 })).toThrow(/auditIntervalMs/);
    expect(() => build({ auditIntervalMs: Number.NaN })).toThrow(/auditIntervalMs/);
  });

  it.each([
    ['[{"active":true}]', '[{"active":1}]', true],
    ['["a,b"]', '["a","b"]', true],
    ['{}', '{"__proto__":1}', true],
    ['{"rows":[1,2]}', '{"rows":[2,1]}', false],
    ['[{"a":1,"b":[]},{"a":2}]', '[{"a":2},{"b":[],"a":1}]', false],
    // Rows as lists: another order of rows, and two values that were swapped.
    ['[["std",19,7],["low",5,1]]', '[["low",5,1],["std",19,7]]', false],
    ['[["std",19,7],["low",5,1]]', '[["std",7,19],["low",5,1]]', true],
    ['[["KZ",["a","b"]]]', '[["KZ",["b","a"]]]', false],
  ])('turns %s into %s: a change is %s', async (before, now, expected) => {
    expect(await hasChanged(before, now, now)).toBe(expected);
    expect(await hasChanged(before, now, '"something else"')).toBe(false);
  });
});

describe('regular audits', () => {
  let sync: SynclithServer<User>;
  afterEach(() => {
    vi.useRealTimers();
    for (const connection of sync.connections) connection.close();
  });

  it('tell connected clients about a change that was repaired', async () => {
    const [table, box] = [new Table('KZ'), new Inbox()];
    sync = build({ auditIntervalMs: 50, auditRepair: true }).dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    sync.connect(ALICE, box.send);
    await box.next('ready');
    table.rows.push('DE');
    expect((await box.next('changed')).versions).toEqual(await sync.versions(ALICE));
    expect(await box.silence()).toEqual([]);
    expect(await data(sync, ALICE, 'countries')).toEqual(['KZ', 'DE']);
  });

  it('only report unless told otherwise', async () => {
    const [table, box] = [new Table('KZ'), new Inbox()];
    sync = build({ auditIntervalMs: 30 }).dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    sync.connect(ALICE, box.send);
    await box.next('ready');
    table.rows.push('DE');
    await until(() => counter(sync, 'unreported_changes') >= 1);
    expect(await box.silence()).toEqual([]);
  });

  it('do not happen by default', async () => {
    sync = build().dataset('countries', () => []);
    await sync.fetch(ALICE, 'countries');
    sync.connect(ALICE, new Inbox().send);
    await wait(100);
    expect(counter(sync, 'audits')).toBe(0);
  });

  it('happen only while somebody is connected', async () => {
    sync = build({ auditIntervalMs: 20 }).dataset('countries', () => []);
    await sync.fetch(ALICE, 'countries');
    await wait(80);
    expect(counter(sync, 'audits')).toBe(0);
    const connection = sync.connect(ALICE, new Inbox().send);
    await until(() => counter(sync, 'audits') >= 1);
    connection.close();
    await wait(50);
    const done = counter(sync, 'audits');
    await wait(80);
    expect(counter(sync, 'audits')).toBe(done);
    // And again for the next one.
    sync.connect(ALICE, new Inbox().send);
    await until(() => counter(sync, 'audits') > done);
  });

  it('look at everything in its own time', async () => {
    const [early, late] = [new Table(), new Table()];
    sync = build({ auditIntervalMs: 400 }).dataset('early', early.load).dataset('late', late.load);
    await sync.fetch(ALICE, 'early');
    sync.connect(ALICE, new Inbox().send);
    await wait(200);
    await sync.fetch(ALICE, 'late');
    await until(() => early.loads === 2);
    expect(late.loads).toBe(1);
    await until(() => late.loads === 2);
  });

  it('sleep until there is something to do', async () => {
    sync = build({ auditIntervalMs: 30_000 }).dataset('countries', () => []);
    await sync.fetch(ALICE, 'countries');
    const look = vi.spyOn(sync, 'auditDue');
    for (const who of [ALICE, BOB, EVE]) sync.connect(who, new Inbox().send);
    await wait(150);
    expect(look).toHaveBeenCalledTimes(1);
    // They do not sleep on when everybody has left.
    for (const connection of sync.connections) connection.close();
    await wait(10);
    sync.connect(ALICE, new Inbox().send);
    await until(() => look.mock.calls.length === 2);
  });

  it('announce a repair at once', async () => {
    const [table, box] = [new Table('KZ'), new Inbox()];
    sync = build({ pollIntervalMs: 60_000 }).dataset('countries', table.load);
    await sync.fetch(ALICE, 'countries');
    sync.connect(ALICE, box.send);
    await box.next('ready');
    sync.nudge();
    await until(() => counter(sync, 'polls') === 1);
    table.rows.push('DE');
    await sync.audit({ repair: true });
    await box.next('changed');
  });

  it('lose two calls and no slot to loaders that hang', async () => {
    const releases: (() => void)[] = [];
    let calls = 0;
    let hangs = false;
    sync = build({ maxConcurrentLoads: 2 });
    // As many as there are slots, and more, all from a source that no longer answers.
    for (const name of ['a', 'b', 'c', 'd']) {
      sync.dataset(name, () => {
        if (!hangs) return [];
        calls += 1;
        return new Promise((resolve) => releases.push(() => resolve([])));
      });
      await sync.fetch(ALICE, name);
    }
    hangs = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const audits = [1, 2, 3, 4, 5, 6].map(() => sync.audit());
    const results = await finish(Promise.allSettled(audits));
    vi.useRealTimers();
    for (const result of results) {
      // An empty list would say that everything is in order.
      expect(String((result as PromiseRejectedResult).reason)).toContain(
        'Not everything could be audited, because loaders have not returned: a, b',
      );
    }
    expect(calls).toBe(2);
    expect(counter(sync, 'load_failures')).toBe(2);

    // Both slots are free.
    let arrived = 0;
    for (const name of ['countries', 'currencies']) {
      sync.dataset(name, async () => {
        arrived += 1;
        await until(() => arrived === 2);
        return ['KZ'];
      });
    }
    await Promise.all(['countries', 'currencies'].map((name) => sync.fetch(ALICE, name)));
    sync.unregister('countries');
    sync.unregister('currencies');

    hangs = false;
    for (const release of releases) release();
    await wait(5);
    expect(await sync.audit()).toEqual([]);
    expect(counter(sync, 'audits')).toBe(4);
  });

  it.each([0, 1, 2])('find changes in spite of a slow loader at position %i', async (position) => {
    const [first, second] = [new Table(), new Table()];
    let isSlow = false;
    const datasets: [string, () => unknown][] = [
      ['first', first.load],
      ['second', second.load],
    ];
    // It always returns, but never in time.
    const slow = () =>
      isSlow ? new Promise((resolve) => setTimeout(() => resolve([]), 90_000)) : [];
    datasets.splice(position, 0, ['slow', slow]);
    sync = build();
    for (const [name, load] of datasets) {
      sync.dataset(name, load);
      await sync.fetch(ALICE, name);
    }
    isSlow = true;
    first.rows.push('unreported');
    second.rows.push('unreported');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let index = 0; index < 3; index += 1) {
      const names = (await finish(sync.audit())).map(({ dataset }) => dataset).sort();
      expect(names).toEqual(['first', 'second']);
    }
    vi.useRealTimers();
    expect(counter(sync, 'load_failures')).toBeGreaterThanOrEqual(1);
  });

  it('say so when they end early, and continue where they were', async () => {
    const [before, after] = [new Table(), new Table()];
    let hangs = false;
    let releases: (() => void)[] = [];
    const hanging = () => (hangs ? new Promise((resolve) => releases.push(() => resolve([]))) : []);
    sync = build()
      .dataset('before', before.load)
      .dataset('hanging', hanging)
      .dataset('hanging-too', hanging)
      .dataset('after', after.load);
    for (const name of sync.datasets) await sync.fetch(ALICE, name);
    before.rows.push('unreported');
    after.rows.push('unreported');
    hangs = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expect(finish(sync.audit({ repair: true }))).rejects.toThrow(/Not everything/);
    expect(after.loads).toBe(1);
    // What was found until then is not lost.
    expect(counter(sync, 'unreported_changes')).toBe(1);
    const versions = await sync.versions(ALICE);
    expect(versions['before']).toMatch(/\.1$/);
    expect(versions['after']).toMatch(/\.0$/);

    for (const release of releases) release();
    releases = [];
    await new Promise((resolve) => setImmediate(resolve));
    // Now it is the first one. That the last two hang again does not matter to it.
    expect(await finish(sync.audit({ repair: true }))).toEqual([view('after')]);
    vi.useRealTimers();
    for (const release of releases) release();
  });

  it.each([true, false])(
    'find changes in spite of a slow partition, first: %s',
    async (isFirst) => {
      const table = new Table();
      let isSlow = false;
      sync = build().dataset('departments', {
        partition: ({ org }) => org,
        load: ({ partition }) => {
          if (partition === 'globex') return table.load();
          return isSlow ? new Promise((resolve) => setTimeout(() => resolve([]), 90_000)) : [];
        },
      });
      for (const who of isFirst ? [ALICE, EVE] : [EVE, ALICE]) await sync.fetch(who, 'departments');
      isSlow = true;
      table.rows.push('unreported');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      for (let index = 0; index < 3; index += 1) {
        const found = await finish(sync.audit());
        expect(found.map(({ partition }) => partition)).toEqual(['globex']);
      }
      vi.useRealTimers();
      // One report for each audit that has to do without the slow one.
      expect(counter(sync, 'load_failures')).toBeGreaterThanOrEqual(3);
    },
  );

  it('need only short visits to find and repair something', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const tables = names.map((name) => new Table(name));
    sync = build({ auditIntervalMs: 100, auditRepair: true });
    for (const [index, name] of names.entries()) {
      sync.dataset(name, async () => {
        await wait(40);
        return tables[index]!.load();
      });
      await sync.fetch(ALICE, name);
    }
    const before = await sync.versions(ALICE);
    for (const { rows } of tables) rows.push('unreported');
    const deadline = Date.now() + 8000;
    for (;;) {
      const now = await sync.versions(ALICE);
      if (names.every((name) => now[name] !== before[name])) break;
      expect(Date.now()).toBeLessThan(deadline);
      // Nobody stays long enough for all five.
      const connection = sync.connect(ALICE, new Inbox().send);
      await wait(60);
      connection.close();
    }
  }, 10_000);

  it('begin nothing new when everybody has left, and nothing twice', async () => {
    const tables = Array.from({ length: 10 }, () => new Table());
    sync = build({ auditIntervalMs: 50 });
    let running = 0;
    let most = 0;
    for (const [index, table] of tables.entries()) {
      sync.dataset(String(index), async () => {
        const rows = table.load();
        if (table.loads > 1) {
          running += 1;
          most = Math.max(most, running);
          await wait(50);
          running -= 1;
        }
        return rows;
      });
      await sync.fetch(ALICE, String(index));
    }
    await wait(50);
    const total = () => tables.reduce((sum, { loads }) => sum + loads, 0);
    for (let index = 0; index < 3; index += 1) {
      const connection = sync.connect(ALICE, new Inbox().send);
      await until(() => running > 0);
      connection.close();
    }
    await until(() => running === 0);
    const loads = total();
    await wait(150);
    expect(total()).toBe(loads);
    expect(most).toBe(1);
  });

  it('do not run loaders as whoever has connected first', async () => {
    const tenant = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    sync = build({ auditIntervalMs: 30 }).dataset('departments', {
      partition: ({ org }) => org,
      load: ({ partition }) => {
        seen.push(tenant.getStore());
        return partition;
      },
    });
    await sync.fetch(EVE, 'departments');
    tenant.run('acme', () => sync.connect(ALICE, new Inbox().send));
    await until(() => seen.length >= 3);
    expect(new Set(seen)).toEqual(new Set([undefined]));
  });

  it.each(['fails', 'never answers'])(
    'are counted and repeated when the database %s',
    async (problem) => {
      const store = new MemoryVersionStore();
      const read = store.read.bind(store);
      let isDown = false;
      let release = () => {};
      store.read = (partitions) => {
        if (!isDown) return read(partitions);
        if (problem === 'fails') throw new Error('the database is gone');
        return new Promise((resolve) => (release = () => resolve(read(partitions)))) as never;
      };
      const box = new Inbox();
      sync = build({ store, auditIntervalMs: 30 }).dataset('countries', () => []);
      await sync.fetch(ALICE, 'countries');
      sync.connect(ALICE, box.send);
      await box.next('ready');
      isDown = true;
      if (problem === 'fails') {
        await until(() => counter(sync, 'audit_failures') >= 2);
        // At their own pace, and not as fast as they can.
        const before = counter(sync, 'audit_failures');
        await wait(100);
        expect(counter(sync, 'audit_failures') - before).toBeLessThanOrEqual(4);
      } else {
        // Ten seconds of patience, without waiting for them.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const deadline = Date.now() + 5000;
        while (counter(sync, 'audit_failures') === 0 && Date.now() < deadline) {
          await vi.advanceTimersByTimeAsync(11_000);
          await new Promise((resolve) => setImmediate(resolve));
        }
        vi.useRealTimers();
      }
      expect(counter(sync, 'audit_failures')).toBeGreaterThanOrEqual(1);
      isDown = false;
      release();
      const done = counter(sync, 'audits');
      if (problem === 'fails') await until(() => counter(sync, 'audits') > done);
    },
  );
});
