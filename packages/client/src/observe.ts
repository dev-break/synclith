import type { SynclithClient, SyncStatus } from './client.js';
import { INITIAL_STATUS } from './client.js';
import type { SynclithError } from './errors.js';
import type { DatasetState } from './slot.js';
import { idleState } from './slot.js';

/**
 * A value that changes over time. This is everything an integration with a framework needs:
 * `get` and `subscribe` fit `useSyncExternalStore` of React, a `shallowRef` of Vue, a store of
 * Svelte or a signal. What the values mean is decided here, once for all frameworks.
 */
export interface Observable<T> {
  /** Current value. It is the same object until something changes, and it is never mutated. */
  get(): T;
  /**
   * Value before anybody has signed in. This is what a server renders: data belongs to a user
   * and lives in the browser.
   */
  readonly initial: T;
  /** Calls `listener` after every change. Observing a lazy dataset loads it. */
  subscribe(listener: () => void): () => void;
}

/** Several datasets seen as one. */
export interface DatasetGroup {
  /** In the order in which the datasets were asked for. */
  readonly states: readonly DatasetState[];
  /** Every dataset can be used, or is known to be unavailable. */
  readonly isReady: boolean;
  /** First error among the datasets that have no usable data. */
  readonly error: SynclithError | null;
}

type Name<D> = Extract<keyof D, string>;

export function observeDataset<D extends object, K extends Name<D>>(
  client: SynclithClient<D>,
  name: K,
): Observable<DatasetState<D[K]>> {
  return {
    get: () => client.get(name),
    initial: idleState(name) as DatasetState<D[K]>,
    subscribe: (listener) => client.subscribe(name, () => listener()),
  };
}

export function observeDatasets<D extends object>(
  client: SynclithClient<D>,
  names: readonly Name<D>[],
): Observable<DatasetGroup> {
  // The caller may change its array later. The subscriptions would not follow.
  const wanted = [...names];
  const read = (): readonly DatasetState[] => wanted.map((name) => client.get(name));
  let group = combine(read());
  return {
    get() {
      const states = read();
      if (states.some((state, index) => state !== group.states[index])) group = combine(states);
      return group;
    },
    initial: combine(wanted.map(idleState)),
    subscribe(listener) {
      const stops = wanted.map((name) => client.subscribe(name, () => listener()));
      return () => {
        for (const stop of stops) stop();
      };
    },
  };
}

export function observeStatus<D extends object>(client: SynclithClient<D>): Observable<SyncStatus> {
  return {
    get: () => client.status,
    initial: INITIAL_STATUS,
    subscribe: (listener) => client.onStatus(() => listener()),
  };
}

/** Data to show: `null` is a value like any other, only missing data is replaced. */
export function withFallback<T, F>(data: T | undefined, fallback: F): T | F {
  return data === undefined ? fallback : data;
}

function combine(states: readonly DatasetState[]): DatasetGroup {
  return {
    states,
    isReady: states.every(({ status }) => status === 'ready' || status === 'unavailable'),
    error: states.find(({ status }) => status === 'error')?.error ?? null,
  };
}
