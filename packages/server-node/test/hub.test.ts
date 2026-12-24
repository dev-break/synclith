import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SynclithServer } from '../src/core.js';
import type { Snapshot } from '../src/store.js';
import { MemoryVersionStore } from '../src/store.js';
import type { User } from './helpers.js';
import { ALICE, BOB, build as create, EVE, Inbox, user, wait } from './helpers.js';

const build = (options: Parameters<typeof create>[0] = {}) =>
  create(options)
    .dataset('countries', () => [])
    .dataset('departments', { partition: ({ org }) => org, load: (_view) => [] })
    .dataset('payroll', { access: ({ role }) => role === 'manager', load: () => [] });

const counter = (sync: SynclithServer<User>, name: string) => sync.metrics.snapshot()[name] ?? 0;
const keys = (message: { versions: object }) => Object.keys(message.versions).sort();

/** Lets a test decide when reads of the hub or of connections may continue. */
class PausedStore extends MemoryVersionStore {
  before: (() => Promise<void> | void) | null = null;
  after: (() => Promise<void> | void) | null = null;

  override read(partitions: ReadonlySet<string>): Snapshot {
    return this.#read(partitions) as never;
  }

  async #read(partitions: ReadonlySet<string>): Promise<Snapshot> {
    const { before, after } = this;
    await before?.();
    const snapshot = super.read(partitions);
    await after?.();
    return snapshot;
  }
}

afterEach(() => void vi.useRealTimers());

const revisionOf = (stamp: string) => Number(stamp.split('.')[3]);

function gate() {
  let open!: () => void;
  let arrived!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const waiting = new Promise<void>((resolve) => (arrived = resolve));
  return {
    open,
    waiting,
    pass: () => {
      arrived();
      return opened;
    },
  };
}

describe('notifications', () => {
  it('begin with exactly the visible versions', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    const ready = await box.next('ready');
    expect(ready).toEqual({
      type: 'ready',
      protocol: 1,
      heartbeat: 20,
      versions: await sync.versions(BOB),
    });
    expect(keys(ready)).toEqual(['countries', 'departments']);
    connection.close();
    expect(await connection.closed).toBe('closed');
  });

  it('carry versions only', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    void sync.bump('countries');
    const { countries } = await sync.versions(BOB);
    expect(await box.next('changed')).toEqual({ type: 'changed', versions: { countries } });
    connection.close();
  });

  it('do not leak across partitions or permissions', async () => {
    const [sync, acme, globex] = [build(), new Inbox(), new Inbox()];
    const connections = [sync.connect(BOB, acme.send), sync.connect(EVE, globex.send)];
    await acme.next('ready');
    await globex.next('ready');
    void sync.bump('departments', { partition: 'acme' });
    void sync.bump('payroll');
    expect(keys(await acme.next('changed'))).toEqual(['departments']);
    expect(await acme.silence()).toEqual([]);
    expect(await globex.silence(0)).toEqual([]);
    for (const connection of connections) connection.close();
  });

  it('merge a burst of changes', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    for (let index = 0; index < 100; index += 1) {
      void sync.bump(['countries', 'departments']);
      if (index % 40 === 0) await wait(1);
    }
    const messages = await box.silence();
    expect(messages.length).toBeLessThanOrEqual(4);
    const { countries } = await sync.versions(BOB);
    expect(messages.at(-1)).toMatchObject({ versions: { countries } });
    connection.close();
  });

  it('give a slow client the latest version instead of a backlog', async () => {
    const sync = build();
    const received: { type: string; versions?: object }[] = [];
    const slow = gate();
    const connection = sync.connect(BOB, async (message) => {
      received.push(message);
      if (message.type === 'changed') await slow.pass();
    });
    await wait(5);
    for (let index = 0; index < 10; index += 1) {
      void sync.bump('countries');
      await wait(5);
    }
    slow.open();
    await wait(30);
    const changed = received.filter(({ type }) => type === 'changed');
    expect(changed).toHaveLength(2);
    const { countries } = await sync.versions(BOB);
    expect(changed[1]!.versions).toEqual({ countries });
    connection.close();
  });

  it('include the change of an epoch', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    await sync.rotateEpoch();
    expect(keys(await box.next('changed'))).toEqual(['countries', 'departments']);
    connection.close();
  });

  it('follow the set of datasets', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    sync.unregister('countries');
    expect(keys(await box.next('manifest'))).toEqual(['departments']);
    sync.dataset('currencies', () => []);
    expect(keys(await box.next('manifest'))).toEqual(['currencies', 'departments']);
    connection.close();
  });

  it('keep idle connections alive', async () => {
    const [sync, box] = [build({ heartbeatIntervalMs: 15 }), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    expect((await box.next('ready')).heartbeat).toBe(0.015);
    await box.next('ping');
    await box.next('ping');
    connection.close();
    await wait(20);
    expect(await box.silence(40)).toEqual([]);
    expect(box.messages).toEqual([]);
  });
});

describe('races', () => {
  it('of a client that connects during a poll: it is not told older versions', async () => {
    const store = new PausedStore();
    const [sync, acme, globex] = [build({ store }), new Inbox(), new Inbox()];
    void sync.bump('departments', { partition: 'globex' });
    const first = sync.connect(BOB, acme.send);
    await acme.next('ready');
    const poll = gate();
    store.after = poll.pass;
    void sync.bump('countries');
    await poll.waiting;
    // The poll under way has not read the partition of this client.
    store.after = null;
    const second = sync.connect(EVE, globex.send);
    const ready = await globex.next('ready');
    expect(ready.versions).toEqual(await sync.versions(EVE));
    poll.open();
    expect(keys(await acme.next('changed'))).toEqual(['countries']);
    expect(await globex.silence()).toEqual([]);
    first.close();
    second.close();
  });

  it('of a client that connects during a poll: it still hears what that poll has found', async () => {
    const store = new PausedStore();
    const [sync, acme, globex] = [build({ store }), new Inbox(), new Inbox()];
    const first = sync.connect(BOB, acme.send);
    await acme.next('ready');
    const poll = gate();
    store.before = poll.pass;
    await poll.waiting;
    store.before = null;
    const second = sync.connect(EVE, globex.send);
    await globex.next('ready');
    void sync.bump('countries');
    poll.open();
    const { countries } = await sync.versions(EVE);
    expect((await globex.next('changed')).versions).toEqual({ countries });
    expect(await globex.silence()).toEqual([]);
    first.close();
    second.close();
  });

  it('of a commit at any moment around connecting: ready or changed report it', async () => {
    for (let ticks = 0; ticks < 12; ticks += 1) {
      const [sync, box] = [build(), new Inbox()];
      const committing = (async () => {
        for (let index = 0; index < ticks; index += 1) await Promise.resolve();
        void sync.bump('countries');
      })();
      const connection = sync.connect(BOB, box.send);
      await committing;
      const latest = (await sync.versions(BOB))['countries'];
      let seen = (await box.next('ready')).versions['countries'];
      if (seen !== latest) seen = (await box.next('changed')).versions['countries'];
      expect(seen, `after ${ticks} ticks`).toBe(latest);
      connection.close();
    }
  });

  it.each([0, 1])('reach the first one of a partition, after %i failures', async (failures) => {
    const store = new PausedStore();
    // Nobody can count on the next regular poll.
    const [sync, box] = [build({ store, pollIntervalMs: 60_000 }), new Inbox()];
    const first = new Inbox();
    const other = sync.connect(BOB, first.send);
    await first.next('ready');
    await wait(5);
    sync.nudge();
    await vi.waitFor(() => expect(counter(sync, 'polls')).toBe(1));
    // Eve is the only one of her partition, and it changes while she is still reading.
    const read = gate();
    store.after = read.pass;
    const connection = sync.connect(EVE, box.send);
    await read.waiting;
    store.after = null;
    let left = failures;
    store.before = () => {
      if (left > 0) {
        left -= 1;
        throw new Error('the database is gone');
      }
    };
    void sync.bump('departments', { partition: 'globex' });
    await vi.waitFor(() => expect(counter(sync, 'polls')).toBe(2), { timeout: 3000 });
    read.open();
    const { departments } = await sync.versions(EVE);
    expect((await box.next('ready')).versions['departments']).not.toBe(departments);
    expect(await box.next('changed')).toEqual({ type: 'changed', versions: { departments } });
    expect(await box.silence()).toEqual([]);
    // One poll for the news, and one for her. Nothing keeps the hub going.
    expect(counter(sync, 'polls')).toBe(3);
    connection.close();
    other.close();
  });

  it('do not wait for the next regular poll after an outage', async () => {
    const store = new PausedStore();
    const [sync, box] = [build({ store, pollIntervalMs: 60_000 }), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    let failures = 1;
    store.before = () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('the database is gone');
      }
    };
    void sync.bump('countries');
    expect(keys(await box.next('changed'))).toEqual(['countries']);
    expect(counter(sync, 'poll_failures')).toBe(1);
    connection.close();
  });

  it('of a poll that overtakes the first read: nothing is lost, nothing goes back', async () => {
    const store = new PausedStore();
    const [sync, first, second] = [build({ store }), new Inbox(), new Inbox()];
    const other = sync.connect(BOB, first.send);
    await first.next('ready');
    const read = gate();
    store.after = read.pass;
    // The new connection reads the old state, and gets it after the change was polled.
    const connection = sync.connect(BOB, second.send);
    await read.waiting;
    store.after = null;
    void sync.bump('countries');
    await first.next('changed');
    read.open();
    const before = (await second.next('ready')).versions['countries']!;
    const after = (await second.next('changed')).versions['countries']!;
    expect(Number(after.split('.')[3])).toBe(Number(before.split('.')[3]) + 1);
    expect(await second.silence()).toEqual([]);
    connection.close();
    other.close();
  });

  it('of a second tab that connects during a poll: it is not told an older version', async () => {
    const store = new PausedStore();
    const [sync, one, two] = [build({ store }), new Inbox(), new Inbox()];
    const first = sync.connect(BOB, one.send);
    await one.next('ready');
    const poll = gate();
    store.after = poll.pass;
    sync.nudge();
    await poll.waiting;
    // The poll has read, but its answer is still on the way. Both tabs have the same partitions.
    store.after = null;
    void sync.bump('countries');
    const second = sync.connect(BOB, two.send);
    const { countries } = (await two.next('ready')).versions;
    expect(countries).toBe((await sync.versions(BOB))['countries']);
    poll.open();
    expect((await one.next('changed')).versions).toEqual({ countries });
    expect(await two.silence()).toEqual([]);
    first.close();
    second.close();
  });

  it('of a poll that was started for clients who have left', async () => {
    const store = new PausedStore();
    const [sync, one, two] = [build({ store }), new Inbox(), new Inbox()];
    const first = sync.connect(BOB, one.send);
    await one.next('ready');
    const poll = gate();
    store.after = poll.pass;
    sync.nudge();
    await poll.waiting;
    store.after = null;
    first.close();
    void sync.bump('countries');
    const second = sync.connect(BOB, two.send);
    await two.next('ready');
    poll.open();
    expect(await two.silence()).toEqual([]);
    second.close();
  });

  it('of everything with everything: versions only grow, and all clients get the last ones', async () => {
    class SlowStore extends MemoryVersionStore {
      override read(partitions: ReadonlySet<string>): Snapshot {
        return this.#read(partitions) as never;
      }
      async #read(partitions: ReadonlySet<string>): Promise<Snapshot> {
        if (Math.random() < 0.5) await wait(Math.random() * 4);
        const snapshot = super.read(partitions);
        if (Math.random() < 0.7) await wait(Math.random() * 8);
        return snapshot;
      }
    }
    const simulate = async (): Promise<string[]> => {
      const problems: string[] = [];
      const sync = build({ store: new SlowStore(), pollIntervalMs: 6 });
      let carol = user('carol');
      const tabs: { seen: Map<string, string>; connection: ReturnType<typeof sync.connect> }[] = [];
      const open = () => {
        const seen = new Map<string, string>();
        const send = async (message: Parameters<Inbox['send']>[0]) => {
          if (message.type === 'ping') return;
          if (message.type !== 'changed') {
            for (const name of seen.keys()) if (!(name in message.versions)) seen.delete(name);
          }
          for (const [name, version] of Object.entries(message.versions)) {
            const before = seen.get(name);
            if (before && revisionOf(version) < revisionOf(before)) {
              problems.push(`${message.type}: ${name} from ${before} to ${version}`);
            }
            seen.set(name, version);
          }
          if (Math.random() < 0.3) await wait(Math.random() * 6);
        };
        const reauthenticate = async () => {
          const found = carol;
          await wait(Math.random() * 4);
          return found;
        };
        tabs.push({ seen, connection: sync.connect(carol, send, { reauthenticate }) });
      };
      open();
      for (let step = 0; step < 25; step += 1) {
        const dice = Math.random();
        if (dice < 0.4) void sync.bump(dice < 0.2 ? 'countries' : 'departments');
        else if (dice < 0.6) {
          carol = user('carol', { role: Math.random() < 0.5 ? 'manager' : 'clerk' });
          void sync.accessChanged('acme:carol');
        } else if (dice < 0.75) open();
        else if (dice < 0.85) tabs.shift()?.connection.close();
        await wait(Math.random() * 5);
      }
      if (tabs.length === 0) open();
      const expected = Object.entries(await sync.versions(carol)).sort();
      const isRight = ({ seen }: (typeof tabs)[number]) =>
        JSON.stringify([...seen].sort()) === JSON.stringify(expected);
      for (let index = 0; index < 100 && !tabs.every(isRight); index += 1) await wait(10);
      if (!tabs.every(isRight)) problems.push('a client was left behind');
      for (const { connection } of tabs) connection.close();
      return problems;
    };
    const rounds = await Promise.all(Array.from({ length: 150 }, simulate));
    expect(rounds.flat()).toEqual([]);
  });

  it('of disconnecting in every phase of the delivery', async () => {
    const sync = build();
    for (let ticks = 0; ticks < 40; ticks += 1) {
      const box = new Inbox();
      const connection = sync.connect(BOB, box.send);
      if (ticks % 3 > 0) await box.next('ready');
      void sync.bump('countries');
      for (let index = 0; index < ticks % 8; index += 1) await Promise.resolve();
      connection.close();
      expect(await connection.closed).toBe('closed');
      box.messages.length = 0;
      await wait(1);
      expect(box.messages).toEqual([]);
    }
    expect(sync.connections).toEqual([]);
    expect(counter(sync, 'connections_closed')).toBe(40);
    expect(counter(sync, 'notifications_failed')).toBe(0);
  });
});

describe('permissions', () => {
  it('that change are announced with a new manifest', async () => {
    const [sync, box] = [build(), new Inbox()];
    let carol = user('carol');
    const connection = sync.connect(carol, box.send, { reauthenticate: () => carol });
    expect(keys(await box.next('ready'))).not.toContain('payroll');
    carol = user('carol', { role: 'manager' });
    void sync.accessChanged('acme:carol');
    expect(keys(await box.next('manifest'))).toContain('payroll');
    expect(connection.principal.role).toBe('manager');
    carol = user('carol');
    void sync.accessChanged('acme:carol');
    expect(keys(await box.next('manifest'))).not.toContain('payroll');
    connection.close();
  });

  it('of somebody else are none of a client’s business', async () => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    void sync.accessChanged('acme:alice');
    expect(await box.silence()).toEqual([]);
    connection.close();
  });

  it('that change twice during authentication end up right', async () => {
    const [sync, box] = [build(), new Inbox()];
    let carol = user('carol');
    const authentication = gate();
    let calls = 0;
    const connection = sync.connect(carol, box.send, {
      reauthenticate: async () => {
        const current = carol;
        calls += 1;
        if (calls === 1) await authentication.pass();
        return current;
      },
    });
    await box.next('ready');
    carol = user('carol', { role: 'manager' });
    void sync.accessChanged('acme:carol');
    await authentication.waiting;
    carol = user('carol');
    void sync.accessChanged('acme:carol');
    await wait(30);
    authentication.open();
    expect(keys(await box.next('manifest'))).toContain('payroll');
    expect(keys(await box.next('manifest'))).not.toContain('payroll');
    connection.close();
  });

  it('that change right after they were looked up are looked up again', async () => {
    const store = new PausedStore();
    const [sync, box] = [build({ store }), new Inbox()];
    let carol = user('carol');
    const connection = sync.connect(carol, box.send, { reauthenticate: () => carol });
    await box.next('ready');
    // From here on, other processes change the permissions. Only the store knows about it.
    const read = gate();
    let reads = 0;
    store.before = () => {
      // The first is the poll that finds the change, the second belongs to the new manifest.
      reads += 1;
      return reads === 2 ? read.pass() : undefined;
    };
    carol = user('carol', { role: 'manager' });
    store.bump([{ partition: '@acme:carol', dataset: '' }]);
    await read.waiting;
    carol = user('carol');
    store.bump([{ partition: '@acme:carol', dataset: '' }]);
    read.open();
    expect(keys(await box.next('manifest'))).toContain('payroll');
    expect(keys(await box.next('manifest'))).not.toContain('payroll');
    expect(await box.silence()).toEqual([]);
    connection.close();
  });

  it('that changed while somebody was connecting are looked up again', async () => {
    const [sync, box] = [build(), new Inbox()];
    // Signed in as a clerk a moment ago, and promoted since then.
    const before = user('carol');
    void sync.accessChanged('acme:carol');
    const reauthenticate = vi.fn(() => user('carol', { role: 'manager' }));
    const connection = sync.connect(before, box.send, { reauthenticate });
    expect(keys(await box.next('ready'))).not.toContain('payroll');
    expect(keys(await box.next('manifest'))).toContain('payroll');
    connection.close();
    // Without a difference, there is nothing to say. Without a history, nothing to look up.
    const quiet = new Inbox();
    const same = sync.connect(user('carol', { role: 'manager' }), quiet.send, { reauthenticate });
    await quiet.next('ready');
    expect(await quiet.silence()).toEqual([]);
    expect(reauthenticate).toHaveBeenCalledTimes(2);
    const lookup = vi.fn(() => BOB);
    const bob = sync.connect(BOB, quiet.send, { reauthenticate: lookup });
    await quiet.next('ready');
    await quiet.silence();
    expect(lookup).not.toHaveBeenCalled();
    same.close();
    bob.close();
  });

  it('are checked in time, however rarely anything else happens', async () => {
    const sync = build({ heartbeatIntervalMs: 60_000, reauthenticateIntervalMs: 30 });
    const started = Date.now();
    const connection = sync.connect(BOB, new Inbox().send, { reauthenticate: () => null });
    expect(await connection.closed).toBe('revoked');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.each([
    ['are gone', null],
    ['are an empty text', '' as never],
    ['belong to somebody else', user('mallory')],
  ])('end the connection if the credentials %s', async (_what, outcome) => {
    const [sync, box] = [build(), new Inbox()];
    const connection = sync.connect(BOB, box.send, { reauthenticate: async () => outcome });
    await box.next('ready');
    void sync.accessChanged('acme:bob');
    expect(await connection.closed).toBe('revoked');
    expect(sync.connections).toEqual([]);
    expect(counter(sync, 'connections_revoked')).toBe(1);
  });

  it('are checked again from time to time', async () => {
    const sync = build({ heartbeatIntervalMs: 10, reauthenticateIntervalMs: 20 });
    let calls = 0;
    const connection = sync.connect(BOB, new Inbox().send, {
      reauthenticate: () => (++calls < 3 ? BOB : null),
    });
    expect(await connection.closed).toBe('revoked');
    expect(calls).toBe(3);
  });
});

describe('failures', () => {
  it('of one transport end only its own connection', async () => {
    const [sync, healthy] = [build(), new Inbox()];
    const broken = sync.connect(ALICE, (message) => {
      if (message.type === 'changed') throw new Error('connection reset');
    });
    const other = sync.connect(BOB, healthy.send);
    await healthy.next('ready');
    void sync.bump('countries');
    await healthy.next('changed');
    expect(await broken.closed).toBe('failed');
    void sync.bump('countries');
    await healthy.next('changed');
    expect(counter(sync, 'notifications_failed')).toBe(1);
    other.close();
  });

  it('of a database that no longer answers do not stop notifications for good', async () => {
    const store = new PausedStore();
    const [sync, box] = [build({ store }), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    vi.useFakeTimers();
    let isGone = true;
    store.before = () => (isGone ? new Promise<void>(() => undefined) : undefined);
    void sync.bump('countries');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(counter(sync, 'poll_failures')).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(counter(sync, 'poll_failures')).toBe(1);
    isGone = false;
    await vi.advanceTimersByTimeAsync(12_000);
    vi.useRealTimers();
    expect(keys(await box.next('changed'))).toEqual(['countries']);
    connection.close();
  });

  it('of authentication end the connection, and are reported', async () => {
    const onError = vi.fn();
    const [sync, box] = [build({ onError }), new Inbox()];
    const connection = sync.connect(BOB, box.send, {
      reauthenticate: () => Promise.reject(new Error('the session store is down')),
    });
    await box.next('ready');
    void sync.accessChanged('acme:bob');
    expect(await connection.closed).toBe('failed');
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'the session store is down' }),
      expect.stringContaining('credentials'),
    );
  });

  it('of the store are survived, and what happened meanwhile is found', async () => {
    let isDown = false;
    class FlakyStore extends MemoryVersionStore {
      override read(partitions: ReadonlySet<string>): Snapshot {
        if (isDown) throw new Error('the database is restarting');
        return super.read(partitions);
      }
    }
    const [sync, box] = [build({ store: new FlakyStore() }), new Inbox()];
    const connection = sync.connect(BOB, box.send);
    await box.next('ready');
    isDown = true;
    void sync.bump('countries');
    expect(await box.silence(60)).toEqual([]);
    isDown = false;
    expect(keys(await box.next('changed'))).toEqual(['countries']);
    expect(counter(sync, 'poll_failures')).toBeGreaterThan(0);
    connection.close();
  });
});

it('looks at the store at its own pace, however many clients come', async () => {
  const store = new PausedStore();
  const sync = build({ store, pollIntervalMs: 100 });
  // Slow enough for somebody new to connect during each look.
  store.after = async () => void (await wait(15));
  const connections = [];
  for (let index = 0; index < 100; index += 1) {
    // Some of them belong to organizations that nobody has asked for before.
    const who = user(`u${index}`, { org: `org${index % 10}` });
    connections.push(sync.connect(who, new Inbox().send));
    await wait(5);
  }
  expect(counter(sync, 'polls')).toBeLessThan(12);
  for (const connection of connections) connection.close();
});

it('does nothing while nobody is connected, and starts again', async () => {
  const [sync, box] = [build(), new Inbox()];
  const connection = sync.connect(BOB, box.send);
  await box.next('ready');
  connection.close();
  const polls = counter(sync, 'polls');
  await wait(60);
  expect(counter(sync, 'polls')).toBe(polls);
  const again = sync.connect(BOB, box.send);
  await box.next('ready');
  void sync.bump('countries');
  await box.next('changed');
  again.close();
});
