import { MemoryStorage } from './memory.js';
import type {
  CacheStorage,
  Inspection,
  StoredDataset,
  WriteCondition,
  WriteOutcome,
} from './types.js';

/**
 * Keeps the client working when browser storage does not.
 *
 * If storage cannot even be opened (private mode, blocked by policy, corrupted profile),
 * everything moves to memory. A single failing operation, such as a write that exceeds the
 * quota, is reported and otherwise ignored: the data is still in memory, only the next page
 * load will have to download it again.
 */
export class SafeStorage implements CacheStorage {
  #storage: CacheStorage;
  /** The storage that failed. It may still contain data from earlier. */
  #abandoned: CacheStorage | null = null;
  readonly #report: (error: unknown) => void;

  constructor(storage: CacheStorage, report: (error: unknown) => void) {
    this.#storage = storage;
    this.#report = report;
  }

  get kind(): 'persistent' | 'memory' {
    return this.#storage.kind;
  }

  async load(context: string): Promise<readonly StoredDataset[]> {
    try {
      return await this.#storage.load(context);
    } catch (error) {
      this.#report(error);
      this.#storage.close();
      this.#abandoned ??= this.#storage;
      this.#storage = new MemoryStorage();
      return this.#storage.load(context);
    }
  }

  read(context: string, name: string): Promise<StoredDataset | null> {
    return this.#guard((storage) => storage.read(context, name), null);
  }

  inspect(context: string, names: readonly string[]): Promise<Inspection> {
    return this.#guard((storage) => storage.inspect(context, names), {
      generation: -1,
      metas: new Map(),
    });
  }

  write(context: string, entry: StoredDataset, condition: WriteCondition): Promise<WriteOutcome> {
    // Generation -1 means that storage failed before the request. Whether a purge happened
    // in between is unknown, so nothing is written.
    if (condition.generation < 0) return Promise.resolve('purged');
    return this.#guard((storage) => storage.write(context, entry, condition), 'purged');
  }

  confirm(context: string, versions: ReadonlyMap<string, string>, at: number): Promise<void> {
    return this.#guard((storage) => storage.confirm(context, versions, at), undefined);
  }

  remove(context: string, name: string, condition: WriteCondition): Promise<void> {
    return this.#guard((storage) => storage.remove(context, name, condition), undefined);
  }

  async purge(context?: string): Promise<void> {
    // Not guarded: whoever asks to erase data has to learn that it did not work.
    await this.#storage.purge(context);
    if (this.#abandoned) {
      await this.#abandoned.purge(context);
      this.#abandoned.close();
    }
  }

  collect(before: number, keep: string): Promise<void> {
    return this.#guard((storage) => storage.collect(before, keep), undefined);
  }

  close(): void {
    this.#storage.close();
  }

  async #guard<T>(operation: (storage: CacheStorage) => Promise<T>, fallback: T): Promise<T> {
    try {
      return await operation(this.#storage);
    } catch (error) {
      this.#report(error);
      return fallback;
    }
  }
}
