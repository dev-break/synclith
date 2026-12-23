import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDbStorage } from '../src/storage/indexeddb.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { SafeStorage } from '../src/storage/safe.js';
import type { CacheStorage, StoredDataset } from '../src/storage/types.js';

let counter = 0;
const entry = (name: string, version: string, data: unknown = version): StoredDataset => ({
  name,
  version,
  data,
  storedAt: 1,
  confirmedAt: 1,
});

describe.each<[string, () => CacheStorage]>([
  ['IndexedDbStorage', () => new IndexedDbStorage(`test-${counter++}`)],
  ['MemoryStorage', () => new MemoryStorage()],
])('%s', (_name, create) => {
  it('stores datasets independently and returns them per context', async () => {
    const storage = create();
    const condition = { base: null, generation: 0 };
    await storage.write('alice', entry('a', 'e.1.0.1', { x: 1 }), condition);
    await storage.write('alice', entry('b', 'e.1.0.7'), condition);
    await storage.write('bob', entry('a', 'e.1.0.3', 'secret'), condition);
    const loaded = await storage.load('alice');
    expect(loaded.map(({ name, version, data }) => [name, version, data])).toEqual([
      ['a', 'e.1.0.1', { x: 1 }],
      ['b', 'e.1.0.7', 'e.1.0.7'],
    ]);
    expect((await storage.read('bob', 'a'))?.data).toBe('secret');
    expect(await storage.read('bob', 'b')).toBeNull();
    storage.close();
  });

  it('keeps contexts apart even if one name is a prefix of another', async () => {
    const storage = create();
    const condition = { base: null, generation: 0 };
    await storage.write('a', entry('x', 'e.1.0.1'), condition);
    await storage.write('ab', entry('x', 'e.1.0.2'), condition);
    await storage.write('a\u0000', entry('x', 'e.1.0.3'), condition);
    expect(await storage.load('a')).toHaveLength(1);
    await storage.purge('a');
    expect(await storage.load('ab')).toHaveLength(1);
    storage.close();
  });

  it('refuses older versions and unrelated versions it was not asked to replace', async () => {
    const storage = create();
    const write = (version: string, base: string | null) =>
      storage.write('c', entry('a', version), { base, generation: 0 });
    expect(await write('e.1.0.5', null)).toBe('stored');
    expect(await write('e.1.0.4', null)).toBe('superseded');
    expect(await write('e.1.ff.1', null)).toBe('conflict');
    expect(await write('e.1.ff.1', 'e.1.0.5')).toBe('stored');
    expect((await storage.read('c', 'a'))?.version).toBe('e.1.ff.1');
    storage.close();
  });

  it('ends at the newest version after concurrent writes in random order', async () => {
    const storage = create();
    const versions = Array.from({ length: 40 }, (_, index) => index + 1).sort(
      () => Math.random() - 0.5,
    );
    await Promise.all(
      versions.map((revision) =>
        storage.write('c', entry('a', `e.1.0.${revision}`), { base: null, generation: 0 }),
      ),
    );
    expect((await storage.read('c', 'a'))?.version).toBe('e.1.0.40');
    storage.close();
  });

  it('refuses writes of requests that started before a purge', async () => {
    const storage = create();
    const before = await storage.inspect('c', ['a']);
    await storage.purge('c');
    const write = (generation: number) =>
      storage.write('c', entry('a', 'e.1.0.1'), { base: null, generation });
    expect(await write(before.generation)).toBe('purged');
    expect(await storage.load('c')).toEqual([]);
    expect(await write((await storage.inspect('c', [])).generation)).toBe('stored');
    storage.close();
  });

  it('confirms only the version that is still stored', async () => {
    const storage = create();
    await storage.write('c', entry('a', 'e.1.0.2'), { base: null, generation: 0 });
    await storage.confirm('c', new Map([['a', 'e.1.0.1']]), 99);
    expect((await storage.read('c', 'a'))?.confirmedAt).toBe(1);
    await storage.confirm('c', new Map([['a', 'e.1.0.2']]), 99);
    expect((await storage.inspect('c', ['a', 'b'])).metas.get('a')?.confirmedAt).toBe(99);
    storage.close();
  });

  it('removes an entry only if it has not been replaced', async () => {
    const storage = create();
    await storage.write('c', entry('a', 'e.1.0.2'), { base: null, generation: 0 });
    await storage.remove('c', 'a', { base: 'e.1.0.1', generation: 0 });
    expect(await storage.read('c', 'a')).not.toBeNull();
    await storage.remove('c', 'a', { base: 'e.1.0.2', generation: 0 });
    expect(await storage.read('c', 'a')).toBeNull();
    storage.close();
  });

  it('collects contexts that have not been used for long', async () => {
    const storage = create();
    for (const context of ['old', 'current']) {
      await storage.write(context, entry('a', 'e.1.0.1'), { base: null, generation: 0 });
      await storage.load(context);
    }
    await storage.collect(Date.now() + 1000, 'current');
    expect(await storage.load('old')).toEqual([]);
    expect(await storage.load('current')).toHaveLength(1);
    storage.close();
  });
});

describe('IndexedDbStorage', () => {
  it('shares data between instances, as tabs do', async () => {
    const name = `shared-${counter++}`;
    const [first, second] = [new IndexedDbStorage(name), new IndexedDbStorage(name)];
    await first.write('c', entry('a', 'e.1.0.2'), { base: null, generation: 0 });
    const outcome = await second.write('c', entry('a', 'e.1.0.1'), { base: null, generation: 0 });
    expect(outcome).toBe('superseded');
    first.close();
    second.close();
  });

  it('reopens a connection the browser has closed', async () => {
    const storage = new IndexedDbStorage(`reopen-${counter++}`);
    await storage.load('c');
    storage.close();
    await storage.write('c', entry('a', 'e.1.0.1'), { base: null, generation: 0 });
    expect(await storage.load('c')).toHaveLength(1);
    storage.close();
  });
});

describe('SafeStorage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('moves to memory when IndexedDB cannot be opened', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    const report = vi.fn();
    const storage = new SafeStorage(new IndexedDbStorage('denied'), report);
    expect(storage.kind).toBe('persistent');
    expect(await storage.load('c')).toEqual([]);
    expect(storage.kind).toBe('memory');
    expect(report).toHaveBeenCalledOnce();
    await storage.write('c', entry('a', 'e.1.0.1'), { base: null, generation: 0 });
    expect(await storage.load('c')).toHaveLength(1);
  });

  it('does not wait forever for a blocked database', async () => {
    vi.spyOn(indexedDB, 'open').mockReturnValue({} as IDBOpenDBRequest);
    const storage = new SafeStorage(new IndexedDbStorage('hang', { openTimeoutMs: 20 }), vi.fn());
    await storage.load('c');
    expect(storage.kind).toBe('memory');
  });

  it('reports a failed write and carries on', async () => {
    const report = vi.fn();
    const inner = new MemoryStorage();
    vi.spyOn(inner, 'write').mockRejectedValue(new DOMException('full', 'QuotaExceededError'));
    const storage = new SafeStorage(inner, report);
    const outcome = await storage.write('c', entry('a', 'e.1.0.1'), { base: null, generation: 0 });
    expect(outcome).toBe('purged');
    expect(report).toHaveBeenCalledOnce();
  });

  it('does not hide that a purge has failed', async () => {
    const inner = new MemoryStorage();
    vi.spyOn(inner, 'purge').mockRejectedValue(new Error('disk'));
    await expect(new SafeStorage(inner, vi.fn()).purge('c')).rejects.toThrow('disk');
  });
});
