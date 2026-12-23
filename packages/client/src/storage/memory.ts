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

/** Used when persistent storage is unavailable, and handy in tests. */
export class MemoryStorage implements CacheStorage {
  readonly kind = 'memory';
  #contexts = new Map<string, Map<string, StoredDataset>>();
  #usedAt = new Map<string, number>();
  #generation = 0;

  async load(context: string): Promise<readonly StoredDataset[]> {
    this.#usedAt.set(context, Date.now());
    return [...(this.#contexts.get(context)?.values() ?? [])];
  }

  async read(context: string, name: string): Promise<StoredDataset | null> {
    return this.#contexts.get(context)?.get(name) ?? null;
  }

  async inspect(context: string, names: readonly string[]): Promise<Inspection> {
    const metas = new Map<string, StoredMeta>();
    for (const name of names) {
      const entry = this.#contexts.get(context)?.get(name);
      if (entry) metas.set(name, entry);
    }
    return { generation: this.#generation, metas };
  }

  async write(
    context: string,
    entry: StoredDataset,
    { base, generation }: WriteCondition,
  ): Promise<WriteOutcome> {
    if (generation !== this.#generation) return 'purged';
    let entries = this.#contexts.get(context);
    if (!entries) this.#contexts.set(context, (entries = new Map()));
    const decision = decide(entries.get(entry.name)?.version ?? null, entry.version, base);
    if (decision === 'conflict') return 'conflict';
    if (decision === 'superseded') return 'superseded';
    entries.set(entry.name, entry);
    return 'stored';
  }

  async confirm(context: string, versions: ReadonlyMap<string, string>, at: number): Promise<void> {
    const entries = this.#contexts.get(context);
    for (const [name, version] of versions) {
      const entry = entries?.get(name);
      if (entry?.version === version && isEarlier(entry.confirmedAt, at)) {
        entries!.set(name, { ...entry, confirmedAt: at });
      }
    }
  }

  async remove(context: string, name: string, { base, generation }: WriteCondition): Promise<void> {
    const entries = this.#contexts.get(context);
    if (generation === this.#generation && entries?.get(name)?.version === base) {
      entries.delete(name);
    }
  }

  async purge(context?: string): Promise<void> {
    this.#generation += 1;
    if (context === undefined) this.#contexts.clear();
    else this.#contexts.delete(context);
  }

  async collect(before: number, keep: string): Promise<void> {
    for (const [context, usedAt] of this.#usedAt) {
      if (usedAt < before && context !== keep) {
        this.#contexts.delete(context);
        this.#usedAt.delete(context);
      }
    }
  }

  close(): void {}
}
