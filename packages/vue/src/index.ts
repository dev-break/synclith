import type {
  DatasetState,
  DatasetStatus,
  Freshness,
  Observable,
  SynclithClient,
  SynclithError,
  SyncStatus,
} from 'synclith';
import { observeDataset, observeDatasets, observeStatus, withFallback } from 'synclith';
import type { ComputedRef, ShallowRef } from 'vue';
import {
  computed,
  getCurrentInstance,
  getCurrentScope,
  hasInjectionContext,
  inject,
  nextTick,
  onMounted,
  onScopeDispose,
  onUnmounted,
  readonly,
  shallowRef,
  ssrContextKey,
} from 'vue';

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
  readonly check: () => Promise<void>;
  /** Downloads the data unconditionally. */
  readonly reload: () => Promise<void>;
}

export interface UseDatasets {
  /** Every dataset can be used, or is known to be unavailable. */
  readonly isReady: ComputedRef<boolean>;
  /** First error among the datasets that have no usable data. */
  readonly error: ComputedRef<SynclithError | null>;
  readonly states: ComputedRef<readonly DatasetState[]>;
}

/** Properties and not methods, because they are meant to be taken out of the object. */
export interface SynclithComposables<D extends object> {
  readonly useDataset: {
    <K extends Extract<keyof D, string>>(name: K): UseDataset<D[K]>;
    <K extends Extract<keyof D, string>>(name: K, fallback: D[K]): UseDataset<D[K], D[K]>;
  };
  readonly useDatasets: (names: readonly Extract<keyof D, string>[]) => UseDatasets;
  readonly useSyncStatus: () => Readonly<ShallowRef<SyncStatus>>;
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

  function useDataset<K extends Name>(name: K, fallback?: D[K]): UseDataset<D[K], D[K]> {
    const state = useObservable(observeDataset(client, name));
    return {
      data: computed(() => withFallback(state.value.data, fallback) as D[K]),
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
    const group = useObservable(observeDatasets(client, names));
    return {
      isReady: computed(() => group.value.isReady),
      error: computed(() => group.value.error),
      states: computed(() => group.value.states),
    };
  }

  function useSyncStatus(): Readonly<ShallowRef<SyncStatus>> {
    return readonly(useObservable(observeStatus(client))) as Readonly<ShallowRef<SyncStatus>>;
  }

  return { useDataset, useDatasets, useSyncStatus } as SynclithComposables<D>;
}

function useObservable<T>(observable: Observable<T>): ShallowRef<T> {
  // Data belongs to a user, and a server renders for everybody. It also renders only once, and
  // never ends the scopes of its components.
  if (isRenderingOnServer()) return shallowRef(observable.initial) as ShallowRef<T>;

  const instance = getCurrentInstance();
  const isHydrating = instance !== null && !instance.isMounted && instance.vnode.el !== null;
  // What the server has rendered. Vue does not correct everything that differs from it.
  const value = shallowRef(isHydrating ? observable.initial : observable.get()) as ShallowRef<T>;
  let isLive = !isHydrating;
  const update = () => {
    if (isLive) value.value = observable.get();
  };
  const goLive = () => {
    isLive = true;
    update();
  };
  const stop = observable.subscribe(update);
  if (getCurrentScope()) onScopeDispose(stop);
  if (isHydrating) {
    onMounted(goLive, instance);
    // Used for the first time while rendering, when it is too late for that hook. Not otherwise:
    // the hook also waits until everything in a <Suspense> has been hydrated.
    if (instance.effect) void nextTick(goLive);
    // A store may outlive the component that was the first to use it and was never mounted.
    onUnmounted(goLive, instance);
  }
  // Subscribing may have changed the value, for example by requesting a lazy dataset.
  update();
  return value;
}

const isRenderingOnServer = (): boolean =>
  hasInjectionContext() && inject(ssrContextKey, null) !== null;
