import type { SynclithError } from './errors.js';
import type { DataSource } from './events.js';

export type Policy =
  /** Show the cached copy at once, verify it in the background. */
  | 'cache-first'
  /** Withhold data until the server has confirmed it, and again once confirmation lapses. */
  | 'verify-first';

export interface DatasetOptions {
  /** Default: `cache-first`. */
  policy?: Policy;
  /** Load it on activation. Otherwise it is loaded on first use. Default: `true`. */
  preload?: boolean;
  /** Keep a copy in browser storage. Turn it off for sensitive data. Default: `true`. */
  persist?: boolean;
  /**
   * Structure version this build of the application understands. Cached and received data
   * with another structure is never handed to the application.
   */
  schema?: number;
  /** Last line of defense against malformed data, for example a schema validator. */
  validate?: (data: unknown) => boolean;
}

export type DatasetStatus =
  /** No active context, or a lazy dataset nobody has asked for. */
  | 'idle'
  | 'loading'
  /** `data` may be used. A failed refresh leaves the status `ready` and sets `error`. */
  | 'ready'
  /** The dataset does not exist, or this user may not see it. */
  | 'unavailable'
  | 'error';

export type Freshness =
  | 'none'
  /** From the cache, not verified yet, or verified too long ago without a live connection. */
  | 'unconfirmed'
  | 'confirmed'
  /** A newer version is known to exist and is being fetched. */
  | 'stale';

export interface DatasetState<T = unknown> {
  readonly name: string;
  /** Shared by all readers. Treat it as immutable. */
  readonly data: T | undefined;
  readonly status: DatasetStatus;
  readonly freshness: Freshness;
  readonly refreshing: boolean;
  readonly version: string | null;
  /** Newest version the server is known to have. */
  readonly latestVersion: string | null;
  readonly source: DataSource | null;
  readonly updatedAt: number | null;
  readonly confirmedAt: number | null;
  readonly error: SynclithError | null;
}

export interface Entry {
  readonly version: string;
  readonly data: unknown;
  readonly storedAt: number;
  readonly source: DataSource;
}

export type Listener<T> = (value: T) => void;

/** A dataset nobody has asked for yet, or any dataset before somebody has signed in. */
export const idleState = (name: string): DatasetState => ({
  name,
  data: undefined,
  status: 'idle',
  freshness: 'none',
  refreshing: false,
  version: null,
  latestVersion: null,
  source: null,
  updatedAt: null,
  confirmedAt: null,
  error: null,
});

/** Mutable state of one dataset inside the client. */
export class Slot {
  readonly name: string;
  readonly options: Readonly<Required<Pick<DatasetOptions, 'policy' | 'preload' | 'persist'>>> &
    DatasetOptions;
  readonly listeners = new Set<Listener<DatasetState>>();
  /** Internal, called on every change. Unlike listeners, they do not keep a dataset in use. */
  readonly watchers = new Set<() => void>();

  entry: Entry | null = null;
  confirmedAt = 0;
  /** Version known to exist on the server that `entry` does not satisfy yet. */
  target: string | null = null;
  announced = false;
  announcedAt: number | null = null;
  unavailable = false;
  refreshing = false;
  error: SynclithError | null = null;
  /** Number of the last flight that produced an answer for this dataset. */
  settled = 0;
  tracked = false;
  /** Storage has been searched for this dataset since activation. */
  lookedUp = false;
  state: DatasetState;

  constructor(name: string, options: DatasetOptions) {
    this.name = name;
    // Not by spreading: a property that is present but undefined would replace the default.
    this.options = {
      ...options,
      policy: options.policy ?? 'cache-first',
      preload: options.preload ?? true,
      persist: options.persist ?? true,
    };
    this.state = idleState(name);
    this.reset();
  }

  reset(): void {
    this.entry = null;
    this.confirmedAt = 0;
    this.unavailable = false;
    this.refreshing = false;
    this.error = null;
    this.lookedUp = false;
    this.tracked = this.options.preload || this.listeners.size > 0;
    this.clearTarget();
  }

  clearTarget(): void {
    this.target = null;
    this.announced = false;
    this.announcedAt = null;
  }

  describe(active: boolean, isConfirmed: (slot: Slot) => boolean): DatasetState {
    const { entry } = this;
    const confirmed = entry !== null && isConfirmed(this);
    const usable = entry !== null && (this.options.policy === 'cache-first' || confirmed);
    let status: DatasetStatus;
    if (!active || !this.tracked) status = 'idle';
    else if (this.unavailable) status = 'unavailable';
    else if (usable) status = 'ready';
    else if (this.error && !this.refreshing) status = 'error';
    else status = 'loading';
    return {
      name: this.name,
      data: status === 'ready' ? entry!.data : undefined,
      status,
      freshness: !entry
        ? 'none'
        : this.target !== null
          ? 'stale'
          : confirmed
            ? 'confirmed'
            : 'unconfirmed',
      refreshing: this.refreshing,
      version: entry?.version ?? null,
      latestVersion: this.target ?? (confirmed ? entry!.version : null),
      source: entry?.source ?? null,
      updatedAt: entry?.storedAt ?? null,
      confirmedAt: this.confirmedAt || null,
      error: this.error,
    };
  }
}

export function sameShallow<T extends object>(a: T, b: T): boolean {
  return (Object.keys(b) as (keyof T)[]).every((key) => Object.is(a[key], b[key]));
}
