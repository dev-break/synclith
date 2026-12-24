import { describe, expect, it, vi } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import { ContextMismatchError, ProtocolError, StaleReferenceError } from '../src/errors.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build, EVE, quiet, register, user, wait } from './helpers.js';

interface Answer {
  protocol: number;
  current: string[];
  changed: Record<string, { version: string; data?: unknown }>;
  ahead: string[];
  unavailable: string[];
  failed: string[];
}

const ask = async (
  sync: SynclithServer<User>,
  who: User,
  known: Record<string, string | null>,
  options?: { includeData?: boolean },
) => JSON.parse(await sync.sync(who, known, options)) as Answer;

const setup = () => register(build());
const caught = async (action: () => unknown): Promise<unknown> => {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('Nothing was thrown');
};

describe('sync', () => {
  it('returns everything in one response on the first load', async () => {
    const answer = await ask(setup(), ALICE, { countries: null, departments: null, limits: null });
    expect(answer.changed['countries']!.data).toEqual(['KZ', 'DE']);
    expect(answer.changed['departments']!.data).toEqual(['acme-hq']);
    expect(answer.changed['limits']!.data).toEqual({ role: 'manager' });
    expect(answer).toMatchObject({ protocol: 1, current: [], ahead: [], unavailable: [] });
    expect(answer.failed).toEqual([]);
  });

  it('confirms unchanged datasets without data, and sends only what has changed', async () => {
    const sync = setup();
    const versions = await sync.versions(ALICE);
    const body = await sync.sync(ALICE, versions);
    expect((JSON.parse(body) as Answer).current).toEqual(['countries', 'departments', 'limits']);
    expect(body).not.toContain('data');
    void sync.bump('countries');
    const answer = await ask(sync, ALICE, versions);
    expect(Object.keys(answer.changed)).toEqual(['countries']);
    expect(answer.current).toEqual(['departments', 'limits']);
  });

  it('compares without data if that is wanted', async () => {
    const sync = setup();
    const answer = await ask(sync, ALICE, { countries: null }, { includeData: false });
    expect(answer.changed).toEqual({
      countries: { version: (await sync.versions(ALICE))['countries'] },
    });
  });

  it('neither confirms nor downgrades a client that is ahead', async () => {
    const sync = setup();
    const ahead = (await sync.versions(ALICE))['countries']!.replace(/\d+$/, '99');
    const answer = await ask(sync, ALICE, { countries: ahead });
    expect(answer).toMatchObject({ ahead: ['countries'], current: [], changed: {} });
  });

  it('treats malformed versions like missing ones', async () => {
    const sync = setup();
    for (const garbage of ['', 'nonsense', 'e.1.0.x', 'x'.repeat(5000)]) {
      const answer = await ask(sync, ALICE, { countries: garbage });
      expect(answer.changed['countries']).toHaveProperty('data');
    }
  });

  it('counts partitions separately, and all of them if none is named', async () => {
    const sync = setup();
    const [acme, globex] = [await sync.versions(ALICE), await sync.versions(EVE)];
    void sync.bump('departments', { partition: 'acme' });
    const after = await sync.versions(ALICE);
    expect(after['departments']).not.toBe(acme['departments']);
    expect((await sync.versions(EVE))['departments']).toBe(globex['departments']);
    void sync.bump('departments');
    expect((await sync.versions(ALICE))['departments']).not.toBe(after['departments']);
    expect((await sync.versions(EVE))['departments']).not.toBe(globex['departments']);
  });

  it('counts a row without a partition as a change of all of them', async () => {
    const sync = setup();
    const [acme, globex] = [await sync.versions(ALICE), await sync.versions(EVE)];
    // As it comes from a column that may be null.
    void sync.bump('departments', { partition: null });
    expect((await sync.versions(ALICE))['departments']).not.toBe(acme['departments']);
    expect((await sync.versions(EVE))['departments']).not.toBe(globex['departments']);
  });

  it('keeps a partition apart that is called like the shared counter', async () => {
    const sync = build().dataset('d', { partition: ({ org }) => org, load: (view) => view });
    const [star, other] = [user('a', { org: '*' }), user('b', { org: 'other' })];
    const before = await sync.versions(other);
    void sync.bump('d', { partition: '*' });
    expect(await sync.versions(other)).toEqual(before);
    expect((await sync.versions(star))['d']).toMatch(/\.1$/);
  });

  it('gives an incomparable version after a change of role', async () => {
    const sync = setup();
    const known = await sync.versions(user('alice', { role: 'manager' }));
    const answer = await ask(sync, user('alice', { role: 'clerk' }), known);
    expect(answer.changed['limits']!.data).toEqual({ role: 'clerk' });
    expect(answer.current).toEqual(['countries', 'departments']);
  });

  it('does not tell forbidden and unknown datasets apart', async () => {
    const sync = setup();
    const guest = user('mallory', { role: 'guest' });
    const answer = await ask(sync, guest, { limits: null, 'no-such-thing': null, __proto__: null });
    expect(answer.unavailable).toEqual(['limits', 'no-such-thing']);
    expect(await sync.versions(guest)).not.toHaveProperty('limits');
    expect(await sync.fetch(guest, 'limits')).toBeNull();
  });

  it('isolates the failure of a loader and does not reveal the reason', async () => {
    const onError = vi.fn();
    const sync = register(build({ onError })).dataset('broken', () => {
      throw new Error('the password is hunter2');
    });
    const body = await sync.sync(ALICE, { broken: null, countries: null });
    expect(JSON.parse(body)).toMatchObject({
      failed: ['broken'],
      changed: { countries: { data: ['KZ', 'DE'] } },
    });
    expect(body).not.toContain('hunter2');
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'the password is hunter2' }),
      'loading "broken" failed',
    );
    expect(sync.metrics.snapshot()['load_failures']).toBe(1);
  });

  it('refuses data that is not JSON instead of changing it silently', async () => {
    const values = [NaN, Infinity, 1n, new Map(), new Set(), Promise.resolve(1)];
    for (const value of values) {
      const sync = setup().dataset('odd', () => [value]);
      const answer = await ask(sync, ALICE, { odd: null, countries: null });
      expect(answer.failed, String(value)).toEqual(['odd']);
      expect(answer.changed).toHaveProperty('countries');
    }
    const nothing = setup().dataset('odd', () => undefined);
    expect((await ask(nothing, ALICE, { odd: null })).failed).toEqual(['odd']);
    const empty = setup().dataset('odd', () => null);
    expect((await ask(empty, ALICE, { odd: null })).changed['odd']).toHaveProperty('data', null);
  });
});

describe('payloads', () => {
  it('are loaded once for requests at the same time', async () => {
    const load = vi.fn(async () => {
      await wait(10);
      return [1];
    });
    const sync = build().dataset('slow', load);
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => ask(sync, ALICE, { slow: null })),
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });

  it('are loaded again after a failure', async () => {
    let fails = true;
    const sync = build().dataset('d', () => {
      if (fails) throw new Error('down');
      return 1;
    });
    expect((await ask(sync, ALICE, { d: null })).failed).toEqual(['d']);
    fails = false;
    expect((await ask(sync, ALICE, { d: null })).changed['d']!.data).toBe(1);
  });

  it('never cross scopes or versions', async () => {
    let value = 1;
    const sync = build().dataset('d', {
      scope: ({ id }) => id,
      load: ({ scope }) => [scope, value],
    });
    const data = async (who: User) => (await ask(sync, who, { d: null })).changed['d']!.data;
    expect(await data(ALICE)).toEqual(['alice', 1]);
    expect(await data(BOB)).toEqual(['bob', 1]);
    value = 2;
    expect(await data(ALICE)).toEqual(['alice', 1]);
    void sync.bump('d');
    expect(await data(ALICE)).toEqual(['alice', 2]);
  });

  it('match the scope of their version, whatever the application does with it', async () => {
    let release!: () => void;
    const busy = new Promise<void>((resolve) => (release = resolve));
    const sync = build({ maxConcurrentLoads: 1 })
      .dataset('slow', () => busy)
      .dataset('d', { scope: ({ grants }) => grants, load: ({ scope }) => [...scope] });
    const alice = user('alice', { grants: new Set(['read']) });
    void sync.fetch(alice, 'slow').catch(quiet);
    const loading = sync.fetch(alice, 'd');
    (alice.grants as Set<string>).add('admin');
    release();
    await loading;
    const bob = user('bob', { grants: new Set(['read']) });
    expect((await sync.fetch(bob, 'd'))!.data).toBe('["read"]');
  });

  it('accept lists that some libraries wrap in a proxy', async () => {
    const roles = new Proxy(['a', 'b'], {});
    const sync = build().dataset('d', { scope: () => ({ roles }), load: ({ scope }) => scope });
    expect((await sync.fetch(ALICE, 'd'))!.data).toBe('{"roles":["a","b"]}');
  });

  it('are not taken from a dataset that had the same name', async () => {
    let finish!: (value: string) => void;
    const sync = build().dataset('d', () => 'first');
    expect((await sync.fetch(ALICE, 'd'))!.data).toBe('"first"');
    sync.unregister('d');
    sync.dataset('d', () => new Promise((resolve) => (finish = resolve)));
    const loading = sync.fetch(ALICE, 'd');
    await wait(1);
    sync.unregister('d');
    sync.dataset('d', () => 'third');
    finish('second');
    expect((await loading)!.data).toBe('"second"');
    expect((await sync.fetch(ALICE, 'd'))!.data).toBe('"third"');
  });

  it('are kept up to a limit, the ones used last', async () => {
    const load = vi.fn((view: { scope: string }) => view.scope);
    const sync = build({ payloadCacheSize: 2 }).dataset('d', { scope: ({ id }) => id, load });
    for (const id of ['a', 'b', 'a', 'c', 'a', 'b']) await ask(sync, user(id), { d: null });
    expect(load.mock.calls.map(([{ scope }]) => scope)).toEqual(['a', 'b', 'c', 'b']);
    const off = build({ payloadCacheSize: 0 }).dataset('d', { scope: ({ id }) => id, load });
    load.mockClear();
    for (const id of ['a', 'a']) await ask(off, user(id), { d: null });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('are loaded by a limited number of loaders at a time, all of them eventually', async () => {
    let [running, most] = [0, 0];
    const sync = build({ maxConcurrentLoads: 3 });
    const names = Array.from({ length: 12 }, (_, index) => `d${index}`);
    for (const name of names) {
      sync.dataset(name, async () => {
        most = Math.max(most, ++running);
        await wait(2);
        running -= 1;
        if (name === 'd1') throw new Error('one that fails gives its place back');
        return name;
      });
    }
    const answer = await ask(sync, ALICE, Object.fromEntries(names.map((name) => [name, null])));
    expect(most).toBe(3);
    expect(Object.keys(answer.changed)).toHaveLength(11);
  });

  it('are timed without the time they have waited for others', async () => {
    const sync = build({ maxConcurrentLoads: 1 });
    for (const name of ['a', 'b', 'c', 'd']) sync.dataset(name, () => wait(30).then(() => 1));
    await ask(sync, ALICE, { a: null, b: null, c: null, d: null });
    const seconds = sync.metrics.snapshot()['load_seconds']!;
    expect(seconds).toBeGreaterThan(0.1);
    expect(seconds).toBeLessThan(0.25);
  });

  it('get the version from before they were loaded', async () => {
    let value = 1;
    const sync = build();
    sync.dataset('d', () => {
      const result = value;
      if (result === 1) {
        value = 2;
        void sync.bump('d');
      }
      return result;
    });
    // A change in the middle of loading may cost one more refresh. It must not go unnoticed.
    const first = (await ask(sync, ALICE, { d: null })).changed['d']!;
    expect(first.data).toBe(1);
    const second = await ask(sync, ALICE, { d: first.version });
    expect(second.changed['d']!.data).toBe(2);
  });
});

describe('declarations', () => {
  it('make loaders accept a view when the data depends on one', () => {
    expect(() => build().dataset('d', { scope: ({ role }) => role, load: () => [] })).toThrow(
      /has to accept a view/,
    );
  });

  it('give loaders the view and never the principal', async () => {
    const load = vi.fn((_view: unknown) => 1);
    const sync = build().dataset('d', { partition: ({ org }) => org, scope: () => ['x'], load });
    await sync.fetch(ALICE, 'd');
    expect(load).toHaveBeenCalledExactlyOnceWith({
      dataset: 'd',
      partition: 'acme',
      scope: ['x'],
    });
    expect(Object.isFrozen(load.mock.calls[0]![0])).toBe(true);
  });

  it('are refused when they are mistaken', async () => {
    const sync = setup();
    expect(() => sync.dataset('countries', () => [])).toThrow(/already registered/);
    expect(() => sync.dataset('', () => [])).toThrow(/empty/);
    expect(() => sync.dataset('x', {} as never)).toThrow(/no loader/);
    expect(() => sync.dataset('x', { schema: 1.5, load: () => [] })).toThrow(/whole number/);
    expect(() => sync.bump('countres')).toThrow(/Unknown dataset/);
    expect(() => sync.bump('countries', { partition: 'acme' })).toThrow(/not partitioned/);
    expect(() => sync.unregister('countres')).toThrow(/Unknown dataset/);
    expect(() => sync.transaction(() => 1)).toThrow(/does not run transactions/);
    expect(() => build({ pollIntervalMs: 0 })).toThrow(RangeError);
    expect(() => sync.bump('countries', { tx: {} })).toThrow(/cannot join a transaction/);
  });

  it('never let anybody in by accident', async () => {
    const promised = build().dataset('d', { access: (async () => false) as never, load: () => 1 });
    await expect(promised.versions(ALICE)).rejects.toThrow(/must not be asynchronous/);
    for (const partition of [undefined, null, NaN, {}]) {
      const lost = build().dataset('d', {
        partition: () => partition as never,
        load: (view) => view.partition,
      });
      await expect(lost.versions(ALICE)).rejects.toThrow(/partition\(\) of "d"/);
      if (partition === null || partition === undefined) continue;
      expect(() => lost.bump('d', { partition: partition as never })).toThrow(/bump\(\)/);
    }
    for (const identity of [undefined, null, '', NaN, {}]) {
      const anonymous = build({ identify: () => identity as never });
      expect(() => anonymous.contextKey(ALICE), String(identity)).toThrow(/identify\(\)/);
      expect(() => build().accessChanged(identity as never)).toThrow(/accessChanged\(\)/);
    }
    expect(build({ identify: () => 7n }).contextKey(ALICE)).toBe(
      build({ identify: () => '7' }).contextKey(ALICE),
    );
  });

  it('ignore the order of a set in a scope', async () => {
    const sync = build().dataset('d', {
      scope: ({ grants }) => grants,
      load: ({ scope }) => [...(scope as Set<string>)],
    });
    const a = await sync.versions(user('a', { grants: new Set(['x', 'y']) }));
    const b = await sync.versions(user('b', { grants: new Set(['y', 'x']) }));
    expect(a).toEqual(b);
  });
});

describe('contexts', () => {
  it('reveal neither identities nor scopes', async () => {
    const sync = setup();
    const exposed = JSON.stringify([await sync.versions(ALICE), sync.contextKey(ALICE)]);
    for (const secret of ['alice', 'acme', 'manager']) expect(exposed).not.toContain(secret);
  });

  it('differ by identity and secret, not by role', () => {
    const sync = setup();
    const other = build({ secret: 'b' });
    const keys = [sync.contextKey(ALICE), sync.contextKey(BOB), other.contextKey(ALICE)];
    expect(new Set(keys).size).toBe(3);
    expect(sync.contextKey(user('alice', { role: 'admin' }))).toBe(sync.contextKey(ALICE));
  });

  it('are checked with every request', async () => {
    const sync = setup();
    const payload = { protocol: 1, context: sync.contextKey(ALICE), known: { countries: null } };
    expect(await sync.handleSync(ALICE, payload)).toContain('KZ');
    await expect(sync.handleSync(BOB, payload)).rejects.toThrow(ContextMismatchError);
    expect(sync.metrics.snapshot()['context_mismatches']).toBe(1);
  });

  it.each([
    [{ protocol: 2 }, 'unsupported_protocol'],
    [{ known: ['countries'] }, 'bad_request'],
    [{ known: { countries: 5 } }, 'bad_request'],
    [{ known: null }, 'bad_request'],
    [{ known: Object.fromEntries([...Array(501).keys()].map((i) => [i, null])) }, 'bad_request'],
    [{ context: null }, 'context_mismatch'],
    [{ context: 'ü'.repeat(16) }, 'context_mismatch'],
  ])('and the rest of the request as well: %j', async (change, code) => {
    const sync = setup();
    const payload = { protocol: 1, context: sync.contextKey(ALICE), known: {}, ...change };
    const error = await caught(() => sync.handleSync(ALICE, payload));
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(code);
    await expect(sync.handleSync(ALICE, [])).rejects.toThrow('Expected a JSON object.');
  });
});

describe('requireCurrent', () => {
  it('accepts current versions and refuses outdated ones', async () => {
    const sync = setup();
    const versions = await sync.versions(ALICE);
    const datasets = ['countries', 'limits'];
    expect(sync.requireCurrent(ALICE, versions, { datasets })).toBeUndefined();
    void sync.bump('countries');
    const error = await caught(() => sync.requireCurrent(ALICE, versions, { datasets }));
    expect(error).toBeInstanceOf(StaleReferenceError);
    const current = (await sync.versions(ALICE))['countries'];
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      error: {
        code: 'stale_reference',
        message: 'Reference data is out of date: countries',
        datasets: { countries: current },
      },
    });
  });

  it('refuses missing claims, lost access, and whatever else a request may contain', async () => {
    const sync = setup();
    const versions = await sync.versions(ALICE);
    for (const claimed of [{}, null, undefined, 'x', [versions], { countries: 1 }]) {
      const error = await caught(() =>
        sync.requireCurrent(ALICE, claimed, { datasets: ['countries'] }),
      );
      expect(error).toBeInstanceOf(StaleReferenceError);
    }
    const guest = user('alice', { role: 'guest' });
    const lost = await caught(() => sync.requireCurrent(guest, versions, { datasets: ['limits'] }));
    expect((lost as StaleReferenceError).datasets).toEqual({ limits: null });
    // "Unavailable" is not a version that a client could claim to have.
    const claimed = await caught(() =>
      sync.requireCurrent(guest, { limits: null }, { datasets: ['limits'] }),
    );
    expect(claimed).toBeInstanceOf(StaleReferenceError);
    expect(() => sync.requireCurrent(ALICE, versions, { datasets: ['typo'] })).toThrow(/Unknown/);
  });
});

it('invalidates every version with a new epoch', async () => {
  const sync = setup();
  const versions = await sync.versions(ALICE);
  await sync.rotateEpoch();
  const answer = await ask(sync, ALICE, versions);
  expect(Object.keys(answer.changed)).toEqual(['countries', 'departments', 'limits']);
});

it('is not disturbed by hooks that fail later', async () => {
  const rejections: unknown[] = [];
  const onRejection = (error: unknown) => rejections.push(error);
  process.on('unhandledRejection', onRejection);
  const log = vi.spyOn(console, 'error').mockImplementation(quiet);
  const sync = build({
    onEvent: async () => Promise.reject(new Error('monitoring is down')),
    onError: async () => Promise.reject(new Error('logging is down as well')),
  }).dataset('d', () => 1);
  await ask(sync, ALICE, { d: null });
  await wait(20);
  process.off('unhandledRejection', onRejection);
  expect(rejections).toEqual([]);
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

it('is not disturbed by hooks that fail', async () => {
  const seen: string[] = [];
  const log = vi.spyOn(console, 'error').mockImplementation(quiet);
  const sync = build({
    onEvent: (name) => {
      seen.push(name);
      throw new Error('monitoring is down');
    },
    onError: () => {
      throw new Error('logging is down as well');
    },
  }).dataset('d', () => 1);
  expect((await ask(sync, ALICE, { d: null })).changed).toHaveProperty('d');
  expect(seen).toEqual(
    expect.arrayContaining(['sync_requests', 'loads', 'load_seconds', 'datasets_changed']),
  );
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});
