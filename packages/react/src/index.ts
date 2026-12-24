import { useEffect, useLayoutEffect, useMemo, useReducer, useSyncExternalStore } from 'react';
import type {
  DatasetGroup,
  DatasetState,
  DatasetStatus,
  Freshness,
  Observable,
  SynclithClient,
  SynclithError,
  SyncStatus,
} from 'synclith';
import { observeDataset, observeDatasets, observeStatus, withFallback } from 'synclith';

export interface UseDataset<T, Data = T | undefined> {
  /** The data, or the fallback while there is none. Replaced, never mutated. */
  readonly data: Data;
  readonly status: DatasetStatus;
  readonly freshness: Freshness;
  /** `data` may be used. */
  readonly isReady: boolean;
  readonly refreshing: boolean;
  readonly error: SynclithError | null;
  readonly version: string | null;
  /** Everything at once, for generic components and developer tools. */
  readonly state: DatasetState<T>;
  /** Asks the server whether the data is current and downloads it if not. Never changes. */
  readonly check: () => Promise<void>;
  /** Downloads the data unconditionally. Never changes. */
  readonly reload: () => Promise<void>;
}

export type UseDatasets = DatasetGroup;

/** Properties and not methods, because they are meant to be taken out of the object. */
export interface SynclithHooks<D extends object> {
  /** A dataset and everything known about it. Renders again when any of it changes. */
  readonly useDataset: {
    <K extends Extract<keyof D, string>>(name: K): UseDataset<D[K]>;
    <K extends Extract<keyof D, string>>(name: K, fallback: D[K]): UseDataset<D[K], D[K]>;
  };
  /** Only the data. Does not render again when a check starts, ends or fails. */
  readonly useDatasetData: {
    <K extends Extract<keyof D, string>>(name: K): D[K] | undefined;
    <K extends Extract<keyof D, string>>(name: K, fallback: D[K]): D[K];
  };
  readonly useDatasets: (names: readonly Extract<keyof D, string>[]) => UseDatasets;
  readonly useSyncStatus: () => SyncStatus;
}

/**
 * Creates hooks for a client. They are typed by the client's datasets and need no provider.
 *
 * ```ts
 * export const reference = createSynclith<ReferenceData>({ ... });
 * export const { useDataset, useSyncStatus } = createHooks(reference);
 * ```
 *
 * A fallback is remembered from the first render with a dataset. `useDataset('countries', [])`
 * is therefore safe, although it creates a new array each time: `data` stays the same object.
 */
export function createHooks<D extends object>(client: SynclithClient<D>): SynclithHooks<D> {
  type Name = Extract<keyof D, string>;

  /** One per dataset, so that components get the same functions every time they render. */
  const sources = new Map<Name, Source<unknown>>();
  const status = observeStatus(client);

  function sourceOf<K extends Name>(name: K): Source<D[K]> {
    let source = sources.get(name);
    if (!source) {
      source = {
        dataset: observeDataset(client, name),
        check: () => client.check([name]),
        reload: () => client.reload([name]),
      };
      sources.set(name, source);
    }
    return source as Source<D[K]>;
  }

  function useDataset<K extends Name>(name: K, fallback?: D[K]): UseDataset<D[K], D[K]> {
    const { dataset, check, reload } = sourceOf(name);
    const state = useObservable(dataset);
    const remembered = useRemembered(fallback, name);
    return useMemo(
      () => ({
        data: withFallback(state.data, remembered) as D[K],
        status: state.status,
        freshness: state.freshness,
        isReady: state.status === 'ready',
        refreshing: state.refreshing,
        error: state.error,
        version: state.version,
        state,
        check,
        reload,
      }),
      [state, remembered, check, reload],
    );
  }

  function useDatasetData<K extends Name>(name: K, fallback?: D[K]): D[K] {
    const { dataset } = sourceOf(name);
    const data = useSnapshot(
      dataset.subscribe,
      () => dataset.get().data,
      () => dataset.initial.data,
    );
    return withFallback(data, useRemembered(fallback, name)) as D[K];
  }

  function useDatasets(names: readonly Name[]): UseDatasets {
    // Usually a new array with the same names each time.
    const key = JSON.stringify(names);
    const group = useMemo(
      () => observeDatasets(client, JSON.parse(key) as readonly Name[]),
      // eslint-disable-next-line react-hooks/exhaustive-deps -- a component may get other hooks
      [client, key],
    );
    return useObservable(group);
  }

  function useSyncStatus(): SyncStatus {
    return useObservable(status);
  }

  return { useDataset, useDatasetData, useDatasets, useSyncStatus } as SynclithHooks<D>;
}

interface Source<T> {
  readonly dataset: Observable<DatasetState<T>>;
  readonly check: () => Promise<void>;
  readonly reload: () => Promise<void>;
}

function useObservable<T>(observable: Observable<T>): T {
  return useSnapshot(observable.subscribe, observable.get, () => observable.initial);
}

/** Layout effects do nothing on a server, and React 18 complains about them. */
const useBeforePaint = typeof document === 'undefined' ? useEffect : useLayoutEffect;

/**
 * `useSyncExternalStore`, and one thing more. React does not update what is hidden, for example
 * in `<Activity>`. When it is shown again, React would first paint what was there before, be it
 * the data of somebody who has signed out in the meantime.
 */
function useSnapshot<T>(
  subscribe: Observable<T>['subscribe'],
  get: () => T,
  getInitial: () => T,
): T {
  const value = useSyncExternalStore(subscribe, get, getInitial);
  const [, renderAgain] = useReducer((count: number) => count + 1, 0);
  useBeforePaint(() => {
    if (!Object.is(get(), value)) renderAgain();
  });
  return value;
}

/** The value of the first render with this `key`. */
function useRemembered<T>(value: T, key: string): T {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- ignoring later values is the purpose
  return useMemo(() => value, [key]);
}
