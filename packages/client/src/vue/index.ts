import type { ComputedRef, ShallowRef } from 'vue';
import { computed, getCurrentScope, onScopeDispose, readonly, shallowRef } from 'vue';
import type { SynclithClient, SyncStatus } from '../client.js';
import type { SynclithError } from '../errors.js';
import type { DatasetState, DatasetStatus, Freshness } from '../slot.js';

export interface UseDataset<T, Data = T | undefined> {
  /** The data, or the fallback while there is none. Replaced, never mutated. */
  readonly data: ComputedRef<Data>;
  readonly status: ComputedRef<DatasetStatus>;
  readonly freshness: ComputedRef<Freshness>;
  /** `data` may be used. */
  readonly isReady: ComputedRef<boolean>;
  readonly refreshing: ComputedRef<boolean>;
  readonly error: ComputedRef<SynclithError | null>;
  readonly version: ComputedRef<string | null>;
  /** Everything at once, for generic components and developer tools. */
  readonly state: Readonly<ShallowRef<DatasetState<T>>>;
  /** Asks the server whether the data is current and downloads it if not. */
  check(): Promise<void>;
  /** Downloads the data unconditionally. */
  reload(): Promise<void>;
}

export interface UseDatasets {
  readonly isReady: ComputedRef<boolean>;
  /** First error among the datasets that have no usable data. */
  readonly error: ComputedRef<SynclithError | null>;
  readonly states: ComputedRef<readonly DatasetState[]>;
}

export interface SynclithComposables<D extends object> {
  useDataset<K extends Extract<keyof D, string>>(name: K): UseDataset<D[K]>;
  useDataset<K extends Extract<keyof D, string>>(name: K, fallback: D[K]): UseDataset<D[K], D[K]>;
  useDatasets(names: readonly Extract<keyof D, string>[]): UseDatasets;
  useSyncStatus(): Readonly<ShallowRef<SyncStatus>>;
}

/**
 * Creates composables for a client. They are typed by the client's datasets and need neither
 * a plugin nor a component, so they also work in Pinia stores and router guards.
 *
 * ```ts
 * export const reference = createSynclith<ReferenceData>({ ... });
 * export const { useDataset, useSyncStatus } = createComposables(reference);
 * ```
 *
 * Inside a component or effect scope, subscriptions end with it.
 */
export function createComposables<D extends object>(
  client: SynclithClient<D>,
): SynclithComposables<D> {
  type Name = Extract<keyof D, string>;

  function useState<K extends Name>(name: K): ShallowRef<DatasetState<D[K]>> {
    const state = shallowRef(client.get(name));
    dispose(client.subscribe(name, (next) => (state.value = next)));
    // Subscribing may have changed the state, for example by requesting a lazy dataset.
    state.value = client.get(name);
    return state;
  }

  function useDataset<K extends Name>(name: K, fallback?: D[K]): UseDataset<D[K], D[K]> {
    const state = useState(name);
    return {
      data: computed(() => (state.value.data ?? fallback) as D[K]),
      status: computed(() => state.value.status),
      freshness: computed(() => state.value.freshness),
      isReady: computed(() => state.value.status === 'ready'),
      refreshing: computed(() => state.value.refreshing),
      error: computed(() => state.value.error),
      version: computed(() => state.value.version),
      state,
      check: () => client.check([name]),
      reload: () => client.reload([name]),
    };
  }

  function useDatasets(names: readonly Name[]): UseDatasets {
    const states = names.map((name) => useState(name));
    return {
      isReady: computed(() =>
        states.every(({ value }) => value.status === 'ready' || value.status === 'unavailable'),
      ),
      error: computed(
        () => states.find(({ value }) => value.status === 'error')?.value.error ?? null,
      ),
      states: computed(() => states.map(({ value }) => value)),
    };
  }

  function useSyncStatus(): Readonly<ShallowRef<SyncStatus>> {
    const status = shallowRef(client.status);
    dispose(client.onStatus((next) => (status.value = next)));
    return readonly(status) as Readonly<ShallowRef<SyncStatus>>;
  }

  return { useDataset, useDatasets, useSyncStatus } as SynclithComposables<D>;
}

function dispose(stop: () => void): void {
  if (getCurrentScope()) onScopeDispose(stop);
}
