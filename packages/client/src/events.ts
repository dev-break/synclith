import type { SynclithError } from './errors.js';

export type ConnectionState =
  /** No channel configured, or no active context. */
  | 'off'
  | 'connecting'
  | 'connected'
  /** Lost. The next attempt is scheduled, polling is active. */
  | 'waiting'
  /** Refused by the server. Polling is active, no further attempts are made. */
  | 'refused';

export type SyncReason =
  | 'startup'
  | 'load'
  | 'manual'
  | 'reload'
  | 'notification'
  | 'reconnect'
  | 'access'
  | 'interval'
  | 'visible'
  | 'online'
  | 'tab'
  | 'conflict'
  | 'retry';

export type DataSource = 'cache' | 'network' | 'tab';

type Event =
  | { readonly type: 'activated'; readonly context: string }
  | {
      readonly type: 'deactivated';
      /** Who ended it: this tab, another tab, or the server. */
      readonly origin: 'local' | 'tab' | 'server';
    }
  /** The local cache has been read. */
  | {
      readonly type: 'hydrated';
      readonly hits: readonly string[];
      readonly misses: readonly string[];
      readonly durationMs: number;
    }
  /** Every preloaded dataset is usable for the first time since activation. */
  | { readonly type: 'ready'; readonly durationMs: number; readonly fromCache: boolean }
  /** One request to the server. */
  | {
      readonly type: 'sync';
      readonly reasons: readonly SyncReason[];
      readonly requested: readonly string[];
      readonly current: readonly string[];
      readonly changed: readonly string[];
      readonly unavailable: readonly string[];
      readonly durationMs: number;
    }
  | {
      readonly type: 'updated';
      readonly dataset: string;
      readonly version: string;
      readonly previous: string | null;
      readonly source: DataSource;
      /** The change was found by comparing versions, no notification had announced it. */
      readonly missed: boolean;
      /** Time since the notification arrived, if there was one. */
      readonly latencyMs: number | null;
    }
  /** An answer was thrown away to protect newer or unrelated data. */
  | {
      readonly type: 'discarded';
      readonly dataset: string | null;
      readonly reason: 'superseded' | 'conflict' | 'context';
    }
  | {
      readonly type: 'notification';
      readonly kind: 'ready' | 'manifest' | 'changed';
      readonly versions: Readonly<Record<string, string>>;
      /** Datasets that turned out to need an update. */
      readonly outdated: readonly string[];
    }
  | {
      readonly type: 'connection';
      readonly state: ConnectionState;
      readonly retryInMs: number | null;
    }
  /** Requests stop until `activate()` is called again. */
  | { readonly type: 'unauthorized' }
  /** The browser is signed in as somebody else. All state has been cleared. */
  | { readonly type: 'context_mismatch' }
  | { readonly type: 'purged' }
  | { readonly type: 'error'; readonly error: SynclithError };

/** Everything the client reports. `at` is a `Date.now()` timestamp. */
export type SynclithEvent = Event & { readonly at: number };
export type SynclithEventInput = Event;

export interface Metrics {
  /** HTTP requests sent. */
  readonly requests: number;
  readonly failedRequests: number;
  /** Versions compared by those requests. */
  readonly checkedDatasets: number;
  /** Datasets found in the local cache when they were first needed after activation. */
  readonly cacheHits: number;
  readonly cacheMisses: number;
  /** `cacheHits / (cacheHits + cacheMisses)`, or `null` before the first activation. */
  readonly cacheHitRate: number | null;
  /** Datasets downloaded for the first time. */
  readonly initialLoads: number;
  /** Datasets replaced by a newer version. */
  readonly updates: number;
  /** Datasets taken over from another tab instead of being downloaded. */
  readonly adoptedFromTabs: number;
  readonly notifications: number;
  /** Notifications that required no work: duplicates, late or already known versions. */
  readonly redundantNotifications: number;
  /** Changes that no notification had announced. */
  readonly missedUpdates: number;
  readonly reconnects: number;
  readonly discardedResponses: number;
  readonly errors: number;
  readonly lastHydrationMs: number | null;
  readonly lastReadyMs: number | null;
  readonly lastSyncMs: number | null;
}

export class MetricsCollector {
  #values = {
    requests: 0,
    failedRequests: 0,
    checkedDatasets: 0,
    cacheHits: 0,
    cacheMisses: 0,
    initialLoads: 0,
    updates: 0,
    adoptedFromTabs: 0,
    notifications: 0,
    redundantNotifications: 0,
    missedUpdates: 0,
    reconnects: 0,
    discardedResponses: 0,
    errors: 0,
    lastHydrationMs: null as number | null,
    lastReadyMs: null as number | null,
    lastSyncMs: null as number | null,
  };
  #connectedBefore = false;

  requestStarted(datasets: number): void {
    this.#values.requests += 1;
    this.#values.checkedDatasets += datasets;
  }

  requestFailed(): void {
    this.#values.failedRequests += 1;
  }

  record(event: SynclithEventInput): void {
    const values = this.#values;
    switch (event.type) {
      case 'activated':
        this.#connectedBefore = false;
        break;
      case 'hydrated':
        values.cacheHits += event.hits.length;
        values.cacheMisses += event.misses.length;
        values.lastHydrationMs = event.durationMs;
        break;
      case 'ready':
        values.lastReadyMs = event.durationMs;
        break;
      case 'sync':
        values.lastSyncMs = event.durationMs;
        break;
      case 'updated':
        if (event.source === 'tab') values.adoptedFromTabs += 1;
        else if (event.source === 'cache') values.cacheHits += 1;
        else if (event.previous === null) values.initialLoads += 1;
        else values.updates += 1;
        if (event.missed) values.missedUpdates += 1;
        break;
      case 'notification':
        values.notifications += 1;
        if (event.kind === 'changed' && event.outdated.length === 0) {
          values.redundantNotifications += 1;
        }
        break;
      case 'connection':
        if (event.state === 'connected') {
          if (this.#connectedBefore) values.reconnects += 1;
          this.#connectedBefore = true;
        }
        break;
      case 'discarded':
        values.discardedResponses += 1;
        break;
      case 'error':
        values.errors += 1;
        break;
    }
  }

  snapshot(): Metrics {
    const { cacheHits, cacheMisses } = this.#values;
    const lookups = cacheHits + cacheMisses;
    return { ...this.#values, cacheHitRate: lookups === 0 ? null : cacheHits / lookups };
  }
}
