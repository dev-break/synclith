import { decide } from '../version.js';
import { isEarlier } from './types.js';
import type {
  CacheStorage,
  Inspection,
  StoredDataset,
  StoredMeta,
  WriteCondition,
  WriteOutcome,
} from './types.js';

const DB_VERSION = 1;
/** Data lives apart from metadata so that version checks never deserialize it. */
const DATA = 'data';
const META = 'meta';
const INFO = 'info';
const GENERATION = 'generation';
const usedAtKey = (context: string) => `used:${context}`;

type MetaRow = StoredMeta & { context: string };
type DataRow = { context: string; name: string; data: unknown };

/** All rows of a context. Arrays sort after strings, which closes the range. */
const contextRange = (context: string) => IDBKeyRange.bound([context], [context, []]);

/**
 * Stores every dataset separately in IndexedDB.
 *
 * Each conditional write reads the current version and writes the new one inside a single
 * read-write transaction. IndexedDB serializes those across all tabs of the origin, so
 * there is no gap in which another tab could slip in a different version.
 */
export class IndexedDbStorage implements CacheStorage {
  readonly kind = 'persistent';
  readonly #name: string;
  readonly #openTimeoutMs: number;
  #connection: Promise<IDBDatabase> | null = null;

  constructor(name: string, options: { openTimeoutMs?: number } = {}) {
    this.#name = name;
    this.#openTimeoutMs = options.openTimeoutMs ?? 3000;
  }

  load(context: string): Promise<readonly StoredDataset[]> {
    return this.#run('readwrite', (tx) => {
      const metas = request<MetaRow[]>(tx.objectStore(META).getAll(contextRange(context)));
      const rows = request<DataRow[]>(tx.objectStore(DATA).getAll(contextRange(context)));
      tx.objectStore(INFO).put(Date.now(), usedAtKey(context));
      return async () => {
        const data = new Map((await rows).map((row) => [row.name, row.data]));
        return (await metas)
          .filter((meta) => data.has(meta.name))
          .map(({ name, version, storedAt, confirmedAt }) => ({
            name,
            version,
            storedAt,
            confirmedAt,
            data: data.get(name),
          }));
      };
    });
  }

  read(context: string, name: string): Promise<StoredDataset | null> {
    return this.#run('readonly', (tx) => {
      const meta = request<MetaRow | undefined>(tx.objectStore(META).get([context, name]));
      const row = request<DataRow | undefined>(tx.objectStore(DATA).get([context, name]));
      return async () => {
        const [found, content] = [await meta, await row];
        if (!found || !content) return null;
        const { version, storedAt, confirmedAt } = found;
        return { name, version, storedAt, confirmedAt, data: content.data };
      };
    });
  }

  inspect(context: string, names: readonly string[]): Promise<Inspection> {
    return this.#run('readonly', (tx) => {
      const generation = request<number | undefined>(tx.objectStore(INFO).get(GENERATION));
      const metas = names.map((name) =>
        request<MetaRow | undefined>(tx.objectStore(META).get([context, name])),
      );
      return async () => {
        const found = (await Promise.all(metas)).filter((meta) => meta !== undefined);
        return {
          generation: (await generation) ?? 0,
          metas: new Map(found.map((meta) => [meta.name, meta])),
        };
      };
    });
  }

  write(
    context: string,
    entry: StoredDataset,
    { base, generation }: WriteCondition,
  ): Promise<WriteOutcome> {
    return this.#run('readwrite', (tx) => {
      let outcome: WriteOutcome = 'stored';
      const currentGeneration = tx.objectStore(INFO).get(GENERATION);
      const current = tx.objectStore(META).get([context, entry.name]);
      // Requests of one transaction finish in order, so both results are available here.
      current.onsuccess = () => {
        const existing = current.result as MetaRow | undefined;
        if (((currentGeneration.result as number | undefined) ?? 0) !== generation) {
          outcome = 'purged';
          return;
        }
        const decision = decide(existing?.version ?? null, entry.version, base);
        if (decision === 'conflict' || decision === 'superseded') {
          outcome = decision;
          return;
        }
        const { name, version, storedAt, confirmedAt, data } = entry;
        tx.objectStore(META).put({ context, name, version, storedAt, confirmedAt });
        tx.objectStore(DATA).put({ context, name, data });
      };
      return async () => outcome;
    });
  }

  confirm(context: string, versions: ReadonlyMap<string, string>, at: number): Promise<void> {
    return this.#run('readwrite', (tx) => {
      const store = tx.objectStore(META);
      for (const [name, version] of versions) {
        const current = store.get([context, name]);
        current.onsuccess = () => {
          const row = current.result as MetaRow | undefined;
          if (row?.version === version && isEarlier(row.confirmedAt, at)) {
            store.put({ ...row, confirmedAt: at });
          }
        };
      }
      return async () => undefined;
    });
  }

  remove(context: string, name: string, { base, generation }: WriteCondition): Promise<void> {
    return this.#run('readwrite', (tx) => {
      const currentGeneration = tx.objectStore(INFO).get(GENERATION);
      const current = tx.objectStore(META).get([context, name]);
      current.onsuccess = () => {
        const row = current.result as MetaRow | undefined;
        if (((currentGeneration.result as number | undefined) ?? 0) !== generation) return;
        if (row?.version !== base) return;
        tx.objectStore(META).delete([context, name]);
        tx.objectStore(DATA).delete([context, name]);
      };
      return async () => undefined;
    });
  }

  purge(context?: string): Promise<void> {
    return this.#run('readwrite', (tx) => {
      const info = tx.objectStore(INFO);
      const generation = info.get(GENERATION);
      generation.onsuccess = () => {
        info.put(((generation.result as number | undefined) ?? 0) + 1, GENERATION);
      };
      for (const store of [tx.objectStore(META), tx.objectStore(DATA)]) {
        if (context === undefined) store.clear();
        else store.delete(contextRange(context));
      }
      return async () => undefined;
    });
  }

  collect(before: number, keep: string): Promise<void> {
    return this.#run('readwrite', (tx) => {
      const info = tx.objectStore(INFO);
      const cursor = info.openCursor(IDBKeyRange.bound(usedAtKey(''), usedAtKey('\uffff')));
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        const context = String(row.key).slice(usedAtKey('').length);
        if (context !== keep && (row.value as number) < before) {
          tx.objectStore(META).delete(contextRange(context));
          tx.objectStore(DATA).delete(contextRange(context));
          row.delete();
        }
        row.continue();
      };
      return async () => undefined;
    });
  }

  close(): void {
    void this.#connection?.then(
      (db) => db.close(),
      () => undefined,
    );
    this.#connection = null;
  }

  async #run<T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => () => Promise<T>,
  ): Promise<T> {
    let tx: IDBTransaction;
    try {
      tx = (await this.#open()).transaction([DATA, META, INFO], mode);
    } catch (error) {
      // The browser may close a connection at any time, e.g. when site data is cleared.
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
      this.#connection = null;
      tx = (await this.#open()).transaction([DATA, META, INFO], mode);
    }
    const finished = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
    const result = body(tx);
    await finished;
    return result();
  }

  #open(): Promise<IDBDatabase> {
    this.#connection ??= this.#connect().catch((error: unknown) => {
      this.#connection = null;
      throw error;
    });
    return this.#connection;
  }

  #connect(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      // Opening can hang forever, for example while another tab blocks an upgrade.
      const timer = setTimeout(
        () => reject(new Error('Opening IndexedDB timed out')),
        this.#openTimeoutMs,
      );
      const opening = indexedDB.open(this.#name, DB_VERSION);
      opening.onupgradeneeded = () => {
        const db = opening.result;
        db.createObjectStore(DATA, { keyPath: ['context', 'name'] });
        db.createObjectStore(META, { keyPath: ['context', 'name'] });
        db.createObjectStore(INFO);
      };
      opening.onerror = () => {
        clearTimeout(timer);
        reject(opening.error ?? new Error('Opening IndexedDB failed'));
      };
      opening.onsuccess = () => {
        clearTimeout(timer);
        const db = opening.result;
        // Never stand in the way of another tab that wants to upgrade or delete.
        db.onversionchange = () => {
          db.close();
          this.#connection = null;
        };
        db.onclose = () => {
          this.#connection = null;
        };
        resolve(db);
      };
    });
  }
}

function request<T>(source: IDBRequest): Promise<T> {
  const promise = new Promise<T>((resolve, reject) => {
    source.onsuccess = () => resolve(source.result as T);
    source.onerror = () => reject(source.error ?? new Error('IndexedDB request failed'));
  });
  // The transaction reports the failure. This only avoids an unhandled rejection.
  promise.catch(() => undefined);
  return promise;
}
