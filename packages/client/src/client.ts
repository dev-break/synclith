import type { Channel, OpenChannel, ServerMessage, WebSocketChannelOptions } from './channel.js';
import { webSocketChannel } from './channel.js';
import { SynclithError, toSynclithError } from './errors.js';
import type {
  ConnectionState,
  Metrics,
  SynclithEvent,
  SynclithEventInput,
  SyncReason,
} from './events.js';
import { MetricsCollector } from './events.js';
import type { DatasetOptions, DatasetState, Listener } from './slot.js';
import { Slot, sameShallow } from './slot.js';
import { IndexedDbStorage } from './storage/indexeddb.js';
import { MemoryStorage } from './storage/memory.js';
import { SafeStorage } from './storage/safe.js';
import type { CacheStorage, Inspection, StoredDataset, StoredMeta } from './storage/types.js';
import type { TabMessage } from './tabs.js';
import { Tabs } from './tabs.js';
import type { HttpTransportOptions, SyncResponse, Transport } from './transport.js';
import { httpTransport, isRecord } from './transport.js';
import { compareVersions, decide, parseVersion } from './version.js';

export interface SynclithOptions<D extends object> extends Partial<HttpTransportOptions> {
  /** Every dataset the application uses. Supporting another one takes one more line here. */
  datasets: { readonly [K in keyof D]: DatasetOptions };
  /** Separates applications that share an origin. Default: `default`. */
  namespace?: string;
  /** Replaces the built-in HTTP transport. */
  transport?: Transport;
  /**
   * Where notifications come from. By default a WebSocket to `<baseUrl>/events`. Pass
   * options to configure it, `externalChannel().channel` to reuse a connection you already
   * have, or `false` to rely on polling.
   */
  channel?: Channel | Partial<WebSocketChannelOptions> | false;
  /** `indexeddb` (default), `memory`, or your own implementation. */
  storage?: 'indexeddb' | 'memory' | CacheStorage;
  /** Cooperate with other tabs. Default: `true`. */
  tabs?: boolean;
  /** Freshness check while notifications are flowing. Default: 5 minutes, `0` disables it. */
  revalidateIntervalMs?: number;
  /** Freshness check without a live connection. Default: 30 seconds, `0` disables it. */
  fallbackIntervalMs?: number;
  /**
   * How long a confirmation is trusted without a live connection. Default: 60 seconds.
   * Keep it above `fallbackIntervalMs`, or `verify-first` data disappears between polls.
   */
  confirmationTtlMs?: number;
  /** Check again when the user returns to a tab after this long. Default: 1 minute. */
  revalidateOnVisibleAfterMs?: number;
  /** Notifications arriving within this window share one request. Default: 50 ms. */
  notificationDelayMs?: number;
  /**
   * Random extra delay before reacting to a notification. Spreads the load when thousands
   * of clients learn about a change at the same moment. Default: 0.
   */
  notificationJitterMs?: number;
  /** Contexts unused for this long are deleted from storage. Default: 30 days. */
  retentionMs?: number;
  /** How long to wait for another tab's request before sending our own. Default: 5 s. */
  tabLockTimeoutMs?: number;
}

export interface SyncStatus {
  readonly context: string | null;
  readonly connection: ConnectionState;
  /** A request is on its way. */
  readonly syncing: boolean;
  /** Every preloaded dataset is usable or known to be unavailable. */
  readonly ready: boolean;
  /** Everything in use is confirmed to be current. */
  readonly confirmed: boolean;
  /** Where cached data lives. `memory` means it will not survive a page reload. */
  readonly storage: 'persistent' | 'memory';
  /** The session was refused. Nothing is synchronized until `activate()` is called again. */
  readonly suspended: boolean;
  readonly lastError: SynclithError | null;
}

/** Before anybody has signed in. `storage` is what a server has, which renders this. */
export const INITIAL_STATUS: SyncStatus = {
  context: null,
  connection: 'off',
  syncing: false,
  ready: false,
  confirmed: false,
  storage: 'memory',
  suspended: false,
  lastError: null,
};

type Name<D> = Extract<keyof D, string>;

/** Why and how a dataset has to be synchronized. Several requests merge into one. */
interface Demand {
  /** Something newer than this moment has to confirm the version. */
  check: number | null;
  /** At least this version is needed. */
  target: string | null;
  /** Download even if the version is current. */
  force: boolean;
  readonly reasons: Set<SyncReason>;
}

/** One request on its way, and what the client knew when it was sent. */
interface Flight {
  readonly number: number;
  readonly batch: ReadonlyMap<string, Demand>;
  readonly open: readonly Slot[];
  readonly bases: ReadonlyMap<string, string | null>;
  readonly targets: ReadonlyMap<string, string | null>;
  readonly inspection: Inspection;
  readonly startedAt: number;
}

interface StorageChanges {
  readonly writes: StoredDataset[];
  readonly confirmed: Map<string, string>;
  readonly removed: string[];
}

interface Waiter {
  readonly slots: readonly Slot[];
  readonly flight: number;
  resolve(): void;
  reject(error: SynclithError): void;
}

/** Everything that belongs to one activation. Asynchronous code compares it by identity. */
interface Session {
  readonly context: string;
  readonly startedAt: number;
  readonly abort: AbortController;
  readonly pending: Map<string, Demand>;
  readonly deferred: Map<string, Demand>;
  readonly waiters: Set<Waiter>;
  hydrated: Promise<void>;
  isHydrated: boolean;
  channel: OpenChannel | null;
  connection: ConnectionState;
  greetedAt: number;
  refusedAt: number;
  lastMessageAt: number;
  lastCheckAt: number;
  running: boolean;
  queued: boolean;
  suspended: boolean;
  readyReported: boolean;
  usedNetwork: boolean;
  failures: number;
  flight: { readonly number: number; readonly names: ReadonlySet<string> } | null;
  dueAt: number;
  flushTimer: Timer;
  deferTimer: Timer;
  pollTimer: Timer;
  expiryTimer: Timer;
}

type Timer = ReturnType<typeof setTimeout> | undefined;

const MAX_BACKOFF_MS = 30_000;
const REOPEN_AFTER_MS = 60_000;
/** Timers hold 31 bits. Anything above, `Infinity` included, would run out at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A duration from the options that is safe to hand to a timer. */
const duration = (value: number | undefined, fallback: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : Math.min(value, MAX_TIMER_MS);

/**
 * Timestamps in storage may come from a time when the clock of the computer was wrong. One
 * from the future would satisfy every freshness check, so it counts as no confirmation.
 */
const credible = (at: number) => (at <= Date.now() ? at : 0);

/** Creates a client. Nothing is requested or stored before `activate()` is called. */
export function createSynclith<D extends object = Record<string, unknown>>(
  options: SynclithOptions<D>,
): SynclithClient<D> {
  return new SynclithClient(options);
}

export class SynclithClient<D extends object = Record<string, unknown>> {
  readonly #slots = new Map<string, Slot>();
  readonly #transport: Transport;
  readonly #channel: Channel | null;
  readonly #storage: SafeStorage;
  readonly #tabs: Tabs;
  readonly #metrics = new MetricsCollector();
  readonly #eventListeners = new Set<Listener<SynclithEvent>>();
  readonly #statusListeners = new Set<Listener<SyncStatus>>();
  readonly #timing: Readonly<{
    revalidate: number;
    fallback: number;
    ttl: number;
    onVisible: number;
    notification: number;
    jitter: number;
    retention: number;
  }>;
  #session: Session | null = null;
  #flights = 0;
  #batchDepth = 0;
  readonly #queue: (() => void)[] = [];
  /** Survives the end of a session, so that its data can still be deleted. */
  #lastContext: string | null = null;
  #lastError: SynclithError | null = null;
  #status: SyncStatus;

  constructor(options: SynclithOptions<D>) {
    for (const [name, dataset] of Object.entries<DatasetOptions>(options.datasets)) {
      this.#slots.set(name, new Slot(name, dataset));
    }
    const namespace = options.namespace ?? 'default';
    this.#transport = options.transport ?? defaultTransport(options);
    this.#channel = chooseChannel(options);
    this.#storage = new SafeStorage(chooseStorage(options.storage, namespace), (cause) =>
      this.#fail(new SynclithError('storage', 'Browser storage failed', { cause })),
    );
    this.#tabs = new Tabs(
      namespace,
      options.tabs ?? true,
      options.tabLockTimeoutMs ?? 5000,
      (message) => this.#onTabMessage(message),
    );
    this.#timing = {
      revalidate: duration(options.revalidateIntervalMs, 5 * 60_000),
      fallback: duration(options.fallbackIntervalMs, 30_000),
      ttl: duration(options.confirmationTtlMs, 60_000),
      onVisible: options.revalidateOnVisibleAfterMs ?? 60_000,
      notification: duration(options.notificationDelayMs, 50),
      jitter: duration(options.notificationJitterMs, 0),
      retention: options.retentionMs ?? 30 * 24 * 3600_000,
    };
    this.#status = this.#describeStatus();
  }

  // -- Lifecycle -------------------------------------------------------------------------

  /**
   * Starts working for a user. `context` is the key returned by `sync.context_key()` on the
   * server. Data cached under one context is never visible in another.
   *
   * Resolves as soon as the cache has been read, before anything is requested. A different
   * active context is closed first, synchronously, so that nothing of it remains visible.
   */
  activate(context: string): Promise<void> {
    if (!context) throw new TypeError('activate() needs a non-empty context key');
    const active = this.#session;
    if (active?.context === context && !active.suspended) return active.hydrated;
    if (active) this.#end(active, 'local', active.context !== context);

    const session: Session = {
      context,
      startedAt: Date.now(),
      abort: new AbortController(),
      pending: new Map(),
      deferred: new Map(),
      waiters: new Set(),
      hydrated: Promise.resolve(),
      isHydrated: false,
      channel: null,
      connection: 'off',
      greetedAt: 0,
      refusedAt: 0,
      lastMessageAt: 0,
      lastCheckAt: 0,
      running: false,
      queued: false,
      suspended: false,
      readyReported: false,
      usedNetwork: false,
      failures: 0,
      flight: null,
      dueAt: 0,
      flushTimer: undefined,
      deferTimer: undefined,
      pollTimer: undefined,
      expiryTimer: undefined,
    };
    this.#session = session;
    this.#lastContext = context;
    this.#lastError = null;
    session.hydrated = this.#hydrate(session);
    this.#batch(() => {
      for (const slot of this.#slots.values()) slot.reset();
      this.#emit({ type: 'activated', context });
      this.#publishAll();
    });
    return session.hydrated;
  }

  /**
   * Stops working for the current user, for example on sign-out. State is cleared before
   * the method returns, and requests that are still running can no longer change anything.
   *
   * Stored data is kept so that the same user starts fast next time. Pass `purge: true` to
   * delete it, for example on shared computers. This also works if the context has already
   * been closed by another tab or by the server. The promise is rejected if the browser does
   * not allow the deletion.
   */
  async deactivate(options: { purge?: boolean } = {}): Promise<void> {
    const context = this.#lastContext;
    if (this.#session) this.#end(this.#session, 'local', true);
    if (!options.purge || context === null) return;
    await this.#purge(context);
  }

  /** Releases everything. The client cannot be used afterwards. */
  destroy(): void {
    if (this.#session) this.#end(this.#session, 'local', false);
    this.#tabs.close();
    this.#storage.close();
    this.#eventListeners.clear();
    this.#statusListeners.clear();
    for (const slot of this.#slots.values()) slot.listeners.clear();
  }

  // -- Reading ----------------------------------------------------------------------------

  /** Current state, synchronously. The object is replaced on every change. */
  get<K extends Name<D>>(name: K): DatasetState<D[K]> {
    return this.#slot(name).state as DatasetState<D[K]>;
  }

  /**
   * Resolves with the data as soon as the dataset's policy allows using it: at once from the
   * cache for `cache-first`, after confirmation for `verify-first`.
   */
  async load<K extends Name<D>>(name: K): Promise<D[K]> {
    const slot = this.#slot(name);
    const session = this.#require();
    await session.hydrated;
    this.#assertCurrent(session);
    this.#track(slot);
    await this.#lookUp(session, slot);
    this.#assertCurrent(session);
    if (slot.state.status !== 'ready' && !slot.unavailable) await this.#join(session, slot);
    // A change may have been announced during the request. It is being fetched already.
    while (this.#session === session && slot.state.status === 'loading' && !slot.error) {
      await new Promise<void>((resolve) => {
        const watcher = () => {
          slot.watchers.delete(watcher);
          resolve();
        };
        slot.watchers.add(watcher);
      });
    }
    this.#assertCurrent(session);
    const { state } = slot;
    if (state.status === 'ready') return state.data as D[K];
    if (state.status === 'unavailable') {
      throw new SynclithError('unavailable', `Dataset "${name}" is not available`, {
        dataset: name,
      });
    }
    throw (
      slot.error ?? new SynclithError('network', `"${name}" is not confirmed`, { dataset: name })
    );
  }

  /**
   * Resolves once the given datasets, by default all preloaded ones, are usable. Datasets
   * the user has no access to count as settled.
   */
  async ready(names?: readonly Name<D>[]): Promise<void> {
    const wanted = names ?? this.#names((slot) => slot.options.preload);
    await Promise.all(
      wanted.map((name) =>
        this.load(name).catch((error: unknown) => {
          if (toSynclithError(error).code !== 'unavailable') throw error;
        }),
      ),
    );
  }

  /** Calls `listener` on every change. Subscribing to a lazy dataset loads it. */
  subscribe<K extends Name<D>>(name: K, listener: Listener<DatasetState<D[K]>>): () => void {
    const slot = this.#slot(name);
    const wrapped = listener as Listener<DatasetState>;
    slot.listeners.add(wrapped);
    this.#track(slot);
    return () => slot.listeners.delete(wrapped);
  }

  /**
   * Versions to send along with a business operation, so that the server can reject it if it
   * was based on outdated data. Datasets without usable data are `null`.
   */
  versions(names: readonly Name<D>[]): Record<string, string | null> {
    return Object.fromEntries(
      names.map((name) => {
        const { state } = this.#slot(name);
        return [name, state.status === 'ready' ? state.version : null];
      }),
    );
  }

  // -- Synchronizing -------------------------------------------------------------------------

  /** Compares versions with the server now and downloads whatever is outdated. */
  check(names?: readonly Name<D>[]): Promise<void> {
    return this.#refresh(names, 'manual', false);
  }

  /** Downloads datasets again even if their version is current. */
  reload(names?: readonly Name<D>[]): Promise<void> {
    return this.#refresh(names, 'reload', true);
  }

  /**
   * Handles the rejection of a business operation. Give it the response body: if the body is
   * a `stale_reference` error, the datasets it names are refreshed and returned. Otherwise
   * the result is `null` and the error is yours to handle.
   */
  async resolveStale(body: unknown): Promise<Name<D>[] | null> {
    const error = isRecord(body) ? body['error'] : undefined;
    if (!isRecord(error) || error['code'] !== 'stale_reference') return null;
    if (!isRecord(error['datasets'])) return null;
    const names = Object.keys(error['datasets']).filter((name) => this.#slots.has(name));
    if (names.length > 0) await this.check(names as Name<D>[]);
    return names as Name<D>[];
  }

  /** Deletes the current user's local copies in memory and storage and downloads them again. */
  async clearCache(): Promise<void> {
    const session = this.#require();
    await this.#purge(session.context);
    if (this.#session !== session) return;
    for (const slot of this.#slots.values()) {
      slot.entry = null;
      slot.confirmedAt = 0;
      slot.clearTarget();
    }
    this.#publishAll();
    if (this.#session === session) await this.check();
  }

  // -- Observing --------------------------------------------------------------------------------

  get status(): SyncStatus {
    return this.#status;
  }

  onStatus(listener: Listener<SyncStatus>): () => void {
    this.#statusListeners.add(listener);
    return () => this.#statusListeners.delete(listener);
  }

  /** Receives everything that happens, for logs, monitoring and developer tools. */
  onEvent(listener: Listener<SynclithEvent>): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  /** Counters since the client was created. */
  metrics(): Metrics {
    return this.#metrics.snapshot();
  }

  async #purge(context: string): Promise<void> {
    try {
      await this.#storage.purge(context);
    } catch (cause) {
      throw new SynclithError('storage', 'Stored data could not be deleted', { cause });
    }
    this.#emit({ type: 'purged' });
  }

  // -- Activation internals ------------------------------------------------------------------------

  async #hydrate(session: Session): Promise<void> {
    const started = performance.now();
    const stored = await this.#storage.load(session.context);
    if (this.#session !== session) return;

    const byName = new Map(stored.map((entry) => [entry.name, entry]));
    const hits: string[] = [];
    const misses: string[] = [];
    this.#batch(() => {
      for (const slot of this.#slots.values()) {
        if (!slot.tracked) continue;
        slot.lookedUp = true;
        const entry = byName.get(slot.name);
        const usable =
          entry && slot.options.persist && !this.#reject(slot, entry.version, entry.data);
        // Validators are foreign code. One that ends the session must not see the data of
        // this user end up in the next one.
        if (this.#session !== session) return;
        if (usable) {
          slot.entry = { ...entry, source: 'cache' };
          hits.push(slot.name);
        } else {
          misses.push(slot.name);
        }
      }
      session.isHydrated = true;
      this.#emit({ type: 'hydrated', hits, misses, durationMs: performance.now() - started });
      this.#publishAll();
    });
    if (this.#session !== session) return;
    this.#listenToPage(session);
    this.#demandCheck(session, 'startup');
    this.#openChannel(session);
    this.#schedulePoll(session);
    void this.#tidy(session, stored);
  }

  /** Deletes what no longer belongs into storage. Nothing waits for it. */
  async #tidy(session: Session, stored: readonly StoredDataset[]): Promise<void> {
    const { context } = session;
    // For example datasets that an earlier release of the application was allowed to store.
    const unwanted = stored.filter(({ name }) => !this.#slots.get(name)?.options.persist);
    if (unwanted.length > 0) {
      const { generation } = await this.#storage.inspect(context, []);
      for (const { name, version } of unwanted) {
        await this.#storage.remove(context, name, { base: version, generation });
      }
    }
    await this.#storage.collect(Date.now() - this.#timing.retention, context);
  }

  /** Reads a dataset that was not needed when the context was activated. */
  async #lookUp(session: Session, slot: Slot): Promise<void> {
    if (slot.lookedUp || slot.entry || !slot.options.persist) return;
    const stored = await this.#storage.read(session.context, slot.name);
    if (this.#session !== session || slot.lookedUp || slot.entry) return;
    slot.lookedUp = true;
    if (!stored || slot.unavailable || this.#reject(slot, stored.version, stored.data)) return;
    if (this.#session !== session) return;
    this.#batch(() => {
      this.#replace(slot, { ...stored, source: 'cache' });
      this.#publish(slot);
    });
  }

  #end(session: Session, origin: 'local' | 'tab' | 'server', announce: boolean): void {
    this.#session = null;
    session.abort.abort();
    session.channel?.close();
    for (const timer of [
      session.flushTimer,
      session.deferTimer,
      session.pollTimer,
      session.expiryTimer,
    ]) {
      clearTimeout(timer);
    }
    const reason = new SynclithError('deactivated', 'The context was closed');
    for (const waiter of session.waiters) waiter.reject(reason);
    session.waiters.clear();
    // Other tabs of the same user have to clear their screens as well.
    if (announce) this.#tabs.send({ type: 'deactivated', context: session.context });
    this.#batch(() => {
      for (const slot of this.#slots.values()) slot.reset();
      this.#publishAll();
      this.#emit({ type: 'deactivated', origin });
    });
  }

  #listenToPage(session: Session): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const { signal } = session.abort;
    const resume = (reason: SyncReason) => {
      session.channel?.wake();
      const age = Date.now() - session.lastCheckAt;
      if (session.connection !== 'connected' || age > this.#timing.onVisible) {
        this.#demandCheck(session, reason);
      }
    };
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'visible') resume('visible');
      },
      { signal },
    );
    window.addEventListener('online', () => resume('online'), { signal });
    // The page comes back from the back/forward cache with a dead socket.
    window.addEventListener(
      'pageshow',
      (event) => {
        if (event.persisted) resume('visible');
      },
      { signal },
    );
  }

  // -- Demands -----------------------------------------------------------------------------------------

  #demandCheck(session: Session, reason: SyncReason, slots?: Iterable<Slot>): void {
    const now = Date.now();
    for (const slot of slots ?? this.#slots.values()) {
      if (slot.tracked) this.#demand(session, slot, { check: now }, reason);
    }
    this.#flush(session, 0);
  }

  #demand(
    session: Session,
    slot: Slot,
    demand: Partial<Pick<Demand, 'check' | 'target' | 'force'>>,
    reason: SyncReason,
  ): void {
    merge(session.pending, slot.name, {
      check: demand.check ?? null,
      target: demand.target ?? null,
      force: demand.force ?? false,
      reasons: new Set([reason]),
    });
  }

  /** Runs pending demands after `delay`. An earlier appointment always wins. */
  #flush(session: Session, delay: number): void {
    if (session.running || !session.isHydrated || !this.#isActive(session)) return;
    if (delay <= 0) {
      clearTimeout(session.flushTimer);
      session.flushTimer = undefined;
      if (session.queued) return;
      session.queued = true;
      // One microtask is enough to combine everything requested in the same tick.
      queueMicrotask(() => {
        session.queued = false;
        void this.#run(session);
      });
      return;
    }
    const dueAt = Date.now() + delay;
    if (session.flushTimer !== undefined && session.dueAt <= dueAt) return;
    clearTimeout(session.flushTimer);
    session.dueAt = dueAt;
    session.flushTimer = setTimeout(() => {
      session.flushTimer = undefined;
      void this.#run(session);
    }, delay);
  }

  /** Repeats demands that could not be satisfied, with exponential backoff. */
  #defer(session: Session, demands: ReadonlyMap<string, Demand>, error?: SynclithError): void {
    if (demands.size === 0 || !this.#isActive(session)) return;
    for (const [name, demand] of demands) {
      merge(session.deferred, name, { ...demand, reasons: new Set(['retry']) });
    }
    session.failures += 1;
    const base = error ? 1000 : 50;
    const ceiling = Math.min(MAX_BACKOFF_MS, base * 2 ** (session.failures - 1));
    clearTimeout(session.deferTimer);
    session.deferTimer = setTimeout(
      () => {
        for (const [name, demand] of session.deferred) merge(session.pending, name, demand);
        session.deferred.clear();
        this.#flush(session, 0);
      },
      ceiling * (0.5 + Math.random() / 2),
    );
  }

  async #refresh(
    names: readonly Name<D>[] | undefined,
    reason: SyncReason,
    force: boolean,
  ): Promise<void> {
    const session = this.#require();
    const slots =
      names?.map((name) => this.#slot(name)) ??
      [...this.#slots.values()].filter((slot) => slot.tracked);
    await session.hydrated;
    this.#assertCurrent(session);
    if (session.suspended) throw sessionEnded();
    const now = Date.now();
    for (const slot of slots) {
      slot.tracked = true;
      this.#demand(session, slot, { check: now, force }, reason);
    }
    const settled = this.#waitFor(session, slots, this.#flights + 1);
    this.#flush(session, 0);
    await settled;
  }

  /** Waits for the synchronization of one dataset, starting it only if necessary. */
  #join(session: Session, slot: Slot): Promise<void> {
    if (session.suspended) {
      return Promise.reject(sessionEnded());
    }
    slot.tracked = true;
    if (session.flight?.names.has(slot.name)) {
      return this.#waitFor(session, [slot], session.flight.number);
    }
    if (!session.pending.has(slot.name)) this.#demand(session, slot, { check: Date.now() }, 'load');
    const settled = this.#waitFor(session, [slot], this.#flights + 1);
    this.#flush(session, 0);
    return settled;
  }

  #waitFor(session: Session, slots: readonly Slot[], flight: number): Promise<void> {
    return new Promise((resolve, reject) => {
      session.waiters.add({ slots, flight, resolve, reject });
      this.#settleWaiters(session);
    });
  }

  #settleWaiters(session: Session): void {
    for (const waiter of session.waiters) {
      if (waiter.slots.some((slot) => slot.settled < waiter.flight)) continue;
      session.waiters.delete(waiter);
      const failed = waiter.slots.find((slot) => slot.error);
      if (failed?.error) waiter.reject(failed.error);
      else waiter.resolve();
    }
  }

  #track(slot: Slot): void {
    if (slot.tracked) return;
    slot.tracked = true;
    const session = this.#session;
    if (session) {
      // Nothing is requested any more, so without an error it would seem to load forever.
      if (session.suspended) slot.error ??= sessionEnded();
      this.#publish(slot);
      if (this.#session !== session || !session.isHydrated) return;
      void this.#lookUp(session, slot);
      this.#demand(session, slot, { check: Date.now() }, 'load');
      this.#flush(session, 0);
    }
  }

  // -- Flights --------------------------------------------------------------------------------------------

  /**
   * Works through pending demands, one request at a time. Whatever comes in during a request
   * is looked at when it is done, so a change announced in the middle of it is not lost.
   */
  async #run(session: Session): Promise<void> {
    if (session.running || session.suspended || this.#session !== session) return;
    session.running = true;
    this.#publishStatus();
    try {
      while (session.pending.size > 0 && !session.suspended && this.#session === session) {
        const batch = new Map(session.pending);
        session.pending.clear();
        const number = ++this.#flights;
        session.flight = { number, names: new Set(batch.keys()) };
        try {
          await this.#tabs.exclusive(session.context, session.abort.signal, () =>
            this.#fly(session, batch, number),
          );
        } catch (cause) {
          if (this.#session !== session) return;
          this.#batch(() => this.#onFlightFailed(session, batch, number, toSynclithError(cause)));
        } finally {
          session.flight = null;
        }
      }
    } finally {
      session.running = false;
      if (this.#session === session) this.#publishStatus();
    }
  }

  async #fly(session: Session, batch: ReadonlyMap<string, Demand>, number: number): Promise<void> {
    const slots = [...batch.keys()].map((name) => this.#slots.get(name)!);
    const persisted = slots.filter((slot) => slot.options.persist).map((slot) => slot.name);

    // Another tab may have done the work while this one was waiting for its turn.
    const inspection = await this.#storage.inspect(session.context, persisted);
    if (this.#session !== session) return;
    await this.#adopt(session, inspection.metas);
    if (this.#session !== session) return;

    const open: Slot[] = [];
    const unconfirmed: Slot[] = [];
    this.#batch(() => {
      for (const slot of slots) {
        const meta = inspection.metas.get(slot.name);
        const demand = batch.get(slot.name)!;
        if (!this.#isSatisfied(slot, demand, meta)) {
          open.push(slot);
          continue;
        }
        slot.settled = number;
        slot.error = null;
        if (demand.check === null && slot.confirmedAt === 0) unconfirmed.push(slot);
        this.#publish(slot);
      }
      this.#settleWaiters(session);
      // Another tab had the announced version already, but confirmed it before this
      // connection was listening. Nothing else is going to confirm it here.
      if (unconfirmed.length > 0) this.#demandCheck(session, 'tab', unconfirmed);
    });
    if (open.length === 0 || this.#session !== session) return;

    const startedAt = Date.now();
    const started = performance.now();
    const bases = new Map(open.map((slot) => [slot.name, slot.entry?.version ?? null]));
    const targets = new Map(open.map((slot) => [slot.name, slot.target]));
    const known = Object.fromEntries(
      open.map((slot) => [slot.name, batch.get(slot.name)!.force ? null : bases.get(slot.name)!]),
    );
    this.#batch(() => {
      for (const slot of open) {
        slot.refreshing = true;
        this.#publish(slot);
      }
    });
    if (this.#session !== session) return;

    this.#metrics.requestStarted(open.length);
    let response: SyncResponse;
    try {
      response = await this.#transport({ context: session.context, known }, session.abort.signal);
    } catch (error) {
      this.#metrics.requestFailed();
      throw error;
    }
    if (this.#session !== session) {
      this.#emit({ type: 'discarded', dataset: null, reason: 'context' });
      return;
    }

    const flight = { number, batch, open, bases, targets, inspection, startedAt };
    let changes: StorageChanges | undefined;
    this.#batch(() => {
      changes = this.#apply(session, flight, response);
      this.#emit({
        type: 'sync',
        reasons: [...new Set([...batch.values()].flatMap((demand) => [...demand.reasons]))],
        requested: open.map((slot) => slot.name),
        current: response.current,
        changed: Object.keys(response.changed),
        unavailable: response.unavailable,
        durationMs: performance.now() - started,
      });
    });

    // The interface is up to date at this point. What follows is for the next page load and
    // for other tabs, and it has to finish before the lock is released.
    await this.#persist(session, changes!, inspection, startedAt);
  }

  /** Brings the answer of the server into memory. Synchronous, inside a batch. */
  #apply(session: Session, flight: Flight, response: SyncResponse): StorageChanges {
    const { number, batch, open, bases, targets, inspection, startedAt } = flight;
    session.usedNetwork = true;
    session.lastCheckAt = startedAt;
    const retry = new Map<string, Demand>();
    let retryError: SynclithError | undefined;
    const changes: StorageChanges = { writes: [], confirmed: new Map(), removed: [] };
    const store = ({ name, options, entry }: Slot) => {
      if (!options.persist || !entry) return;
      const { version, data, storedAt } = entry;
      changes.writes.push({ name, version, data, storedAt, confirmedAt: startedAt });
    };
    const current = new Set(response.current);
    const ahead = new Set(response.ahead);
    const unavailable = new Set(response.unavailable);
    const failed = new Set(response.failed);

    for (const slot of open) {
      // Validators are foreign code as well.
      if (this.#session !== session) break;
      const { name } = slot;
      const demand = batch.get(name)!;
      slot.refreshing = false;
      slot.settled = number;
      slot.error = null;
      const change = Object.hasOwn(response.changed, name) ? response.changed[name] : undefined;

      if (unavailable.has(name)) {
        // Storage may hold a copy that never made it into memory, for example one with
        // another structure. It has to go as well.
        if (slot.entry || inspection.metas.has(name)) changes.removed.push(name);
        slot.entry = null;
        slot.unavailable = true;
        slot.clearTarget();
      } else if (change) {
        const problem = this.#reject(slot, change.version, change.data);
        // The validator that has just run may have ended the session as well.
        if (this.#session !== session) break;
        if (problem) {
          slot.error = problem;
          slot.target = change.version;
          this.#fail(problem);
        } else {
          const decision = decide(slot.entry?.version ?? null, change.version, bases.get(name)!);
          if (decision === 'accept' || (decision === 'same' && demand.force)) {
            this.#replace(slot, { ...change, storedAt: Date.now(), source: 'network' }, demand);
            slot.confirmedAt = startedAt;
            store(slot);
          } else if (decision === 'same') {
            slot.confirmedAt = startedAt;
          } else {
            this.#emit({ type: 'discarded', dataset: name, reason: decision });
            retry.set(name, { ...demand, check: Date.now() });
          }
        }
      } else if (current.has(name) && slot.entry && slot.entry.version === bases.get(name)) {
        slot.unavailable = false;
        slot.confirmedAt = startedAt;
        // Repairs storage that was cleared behind our back.
        const stored = inspection.metas.get(name)?.version === slot.entry.version;
        if (stored) changes.confirmed.set(name, slot.entry.version);
        else store(slot);
      } else if (current.has(name)) {
        // The copy that was confirmed has been replaced in the meantime.
        retry.set(name, { ...demand, check: Date.now() });
      } else if (ahead.has(name)) {
        slot.confirmedAt = 0;
        slot.error = new SynclithError(
          'server_behind',
          `The server knows only an older version of "${name}"`,
          { dataset: name },
        );
        // A replica usually catches up within moments.
        retryError = slot.error;
        retry.set(name, demand);
        this.#fail(slot.error);
      } else {
        slot.error = failed.has(name)
          ? new SynclithError('load_failed', `The server failed to load "${name}"`, {
              dataset: name,
            })
          : new SynclithError('protocol', `The answer does not mention "${name}"`, {
              dataset: name,
            });
        retryError = slot.error;
        retry.set(name, demand);
        this.#fail(slot.error);
      }

      if (slot.target !== null && slot.entry && !slot.error) {
        const relation = compareVersions(slot.target, slot.entry.version);
        const wasKnown = slot.target === targets.get(name);
        if (
          relation === 'same' ||
          relation === 'older' ||
          (relation === 'incomparable' && wasKnown)
        ) {
          slot.clearTarget();
        } else if (wasKnown) {
          // The answer predates a change that had been announced before we asked, for
          // example because it came from a lagging replica.
          retry.set(name, { ...demand, check: null, target: slot.target });
        }
      }
      this.#publish(slot);
    }

    if (this.#session !== session) return changes;
    if (retry.size === 0) session.failures = 0;
    for (const slot of open) if (!retry.has(slot.name)) session.deferred.delete(slot.name);
    this.#defer(session, retry, retryError);
    this.#settleWaiters(session);
    this.#armExpiry(session);
    if (session.connection === 'refused' && Date.now() - session.refusedAt > REOPEN_AFTER_MS) {
      // The server answers again, so whatever it objected to may be resolved.
      this.#openChannel(session);
    }
    return changes;
  }

  async #persist(
    session: Session,
    { writes, confirmed, removed }: StorageChanges,
    { generation, metas }: Inspection,
    confirmedAt: number,
  ): Promise<void> {
    const { context } = session;
    // The answer is newer than what storage contained before the request was sent, so that
    // is what it may replace.
    const conditionFor = (name: string) => ({ base: metas.get(name)?.version ?? null, generation });
    const outcomes = await Promise.all(
      writes.map(async (entry) => ({
        name: entry.name,
        outcome: await this.#storage.write(context, entry, conditionFor(entry.name)),
      })),
    );
    await Promise.all(
      removed.map((name) => this.#storage.remove(context, name, conditionFor(name))),
    );
    if (confirmed.size > 0) await this.#storage.confirm(context, confirmed, confirmedAt);

    const stored = outcomes.filter(({ outcome }) => outcome === 'stored').map(({ name }) => name);
    if (stored.length > 0) this.#tabs.send({ type: 'stored', context, names: stored });
    if (removed.length > 0) this.#tabs.send({ type: 'removed', context, names: [...removed] });

    if (this.#session !== session) return;
    for (const { name, outcome } of outcomes) {
      if (outcome !== 'superseded' && outcome !== 'conflict') continue;
      this.#emit({ type: 'discarded', dataset: name, reason: outcome });
      this.#defer(session, new Map([[name, newCheck('conflict')]]));
    }
  }

  #onFlightFailed(
    session: Session,
    batch: ReadonlyMap<string, Demand>,
    number: number,
    error: SynclithError,
  ): void {
    this.#fail(error);
    if (error.code === 'context_mismatch') {
      // The browser is signed in as somebody else. What is on screen belongs to the previous
      // user and has to go.
      this.#end(session, 'server', false);
      this.#emit({ type: 'context_mismatch' });
      return;
    }
    for (const name of batch.keys()) {
      const slot = this.#slots.get(name)!;
      slot.refreshing = false;
      slot.settled = number;
      slot.error = error;
      this.#publish(slot);
    }
    this.#settleWaiters(session);
    if (error.code === 'unauthorized') this.#suspend(session, error);
    else this.#defer(session, batch, error);
  }

  #suspend(session: Session, error: SynclithError): void {
    if (session.suspended) return;
    session.suspended = true;
    session.channel?.close();
    session.connection = 'off';
    clearTimeout(session.pollTimer);
    clearTimeout(session.deferTimer);
    clearTimeout(session.flushTimer);
    // Nothing is going to arrive any more, so nobody may keep waiting for it.
    for (const waiter of session.waiters) waiter.reject(error);
    session.waiters.clear();
    for (const slot of this.#slots.values()) {
      if (slot.tracked && !slot.unavailable) slot.error ??= error;
    }
    // Without a connection, confirmations lapse. Nothing is going to renew them.
    this.#armExpiry(session);
    this.#publishAll();
    this.#emit({ type: 'unauthorized' });
  }

  #isSatisfied(slot: Slot, demand: Demand, meta: StoredMeta | undefined): boolean {
    if (demand.force || !slot.entry) return false;
    const { version } = slot.entry;
    for (const target of [demand.target, slot.target]) {
      if (target === null) continue;
      const relation = compareVersions(version, target);
      if (relation !== 'same' && relation !== 'newer') return false;
    }
    if (demand.check !== null) {
      const elsewhere = meta?.version === version ? meta.confirmedAt : 0;
      const confirmedAt = Math.max(credible(elsewhere), credible(slot.confirmedAt));
      if (confirmedAt <= demand.check) return false;
      slot.confirmedAt = confirmedAt;
    }
    return true;
  }

  /** Takes over datasets that another tab has stored. */
  async #adopt(session: Session, metas: ReadonlyMap<string, StoredMeta>): Promise<void> {
    const wanted = (slot: Slot, meta: StoredMeta): boolean => {
      if (!slot.tracked || !slot.options.persist) return false;
      // What another tab stores may be an answer from before the server withdrew the dataset.
      if (slot.unavailable) return false;
      if (!slot.entry) return true;
      const relation = compareVersions(meta.version, slot.entry.version);
      // Both timestamps come from the clock of this computer.
      return (
        relation === 'newer' ||
        (relation === 'incomparable' && credible(meta.confirmedAt) > credible(slot.confirmedAt))
      );
    };
    await Promise.all(
      [...metas].map(async ([name, meta]) => {
        const slot = this.#slots.get(name);
        if (!slot || !wanted(slot, meta)) return;
        const stored = await this.#storage.read(session.context, name);
        // Everything may have changed while waiting, so look again.
        if (this.#session !== session || !stored || !wanted(slot, stored)) return;
        if (this.#reject(slot, stored.version, stored.data)) return;
        if (this.#session !== session) return;
        this.#batch(() => {
          this.#replace(slot, { ...stored, source: slot.lookedUp ? 'tab' : 'cache' });
          slot.lookedUp = true;
          // With a connection, a confirmation is trusted until a change is announced. That is
          // only true for confirmations given while this connection was already listening.
          const confirmedAt = credible(stored.confirmedAt);
          const isCovered = session.connection !== 'connected' || confirmedAt >= session.greetedAt;
          slot.confirmedAt = isCovered ? confirmedAt : 0;
          slot.error = null;
          this.#publish(slot);
        });
      }),
    );
  }

  #replace(slot: Slot, entry: NonNullable<Slot['entry']>, demand?: Demand): void {
    const previous = slot.entry?.version ?? null;
    const missed =
      entry.source === 'network' && previous !== null && !slot.announced && !demand?.force;
    const latencyMs = slot.announcedAt === null ? null : Date.now() - slot.announcedAt;
    const { version, data, storedAt, source } = entry;
    slot.entry = { version, data, storedAt, source };
    slot.unavailable = false;
    if (slot.target !== null) {
      const relation = compareVersions(slot.target, version);
      if (relation === 'same' || relation === 'older') slot.clearTarget();
    }
    this.#emit({
      type: 'updated',
      dataset: slot.name,
      version,
      previous,
      source,
      missed,
      latencyMs,
    });
  }

  /** Returns the reason why the application must not see this data, if there is one. */
  #reject(slot: Slot, version: string, data: unknown): SynclithError | null {
    const { schema, validate } = slot.options;
    const dataset = slot.name;
    const parsed = parseVersion(version);
    if (!parsed)
      return new SynclithError('protocol', `Malformed version of "${dataset}"`, { dataset });
    if (schema !== undefined && parsed.schema !== schema) {
      return new SynclithError(
        'schema_mismatch',
        `"${dataset}" has structure ${parsed.schema}, this build expects ${schema}`,
        { dataset },
      );
    }
    let valid = false;
    let cause: unknown;
    try {
      valid = validate?.(data) ?? true;
    } catch (error) {
      cause = error;
    }
    return valid
      ? null
      : new SynclithError('invalid_data', `"${dataset}" failed validation`, { dataset, cause });
  }

  // -- Notifications ------------------------------------------------------------------------------------------

  #openChannel(session: Session): void {
    if (!this.#channel) return;
    session.channel?.close();
    const guard =
      <A extends unknown[]>(handler: (...args: A) => void) =>
      (...args: A) => {
        if (this.#isActive(session)) this.#batch(() => handler(...args));
      };
    const opened = this.#channel({
      context: session.context,
      connecting: guard(() => {
        session.greetedAt = Date.now();
        this.#setConnection(session, 'connecting');
      }),
      greeting: guard(() => {
        session.greetedAt = Date.now();
      }),
      message: guard((message: ServerMessage) => this.#onMessage(session, message)),
      down: guard((retryInMs: number | null, error?: SynclithError) =>
        this.#onDown(session, retryInMs, error),
      ),
    });
    session.channel = opened;
    // The channel may have failed synchronously and ended the session.
    if (this.#session !== session) opened.close();
  }

  #onDown(session: Session, retryInMs: number | null, error: SynclithError | undefined): void {
    if (session.connection === 'connected') {
      // Up to the last sign of life, every change would have been announced.
      for (const slot of this.#slots.values()) {
        if (this.#isConfirmed(slot)) {
          slot.confirmedAt = Math.max(slot.confirmedAt, session.lastMessageAt);
        }
      }
    }
    const refused = retryInMs === null && error !== undefined;
    if (refused) session.refusedAt = Date.now();
    this.#setConnection(session, refused ? 'refused' : 'waiting', retryInMs);
    if (error?.code === 'unauthorized' || error?.code === 'context_mismatch') {
      // Let the HTTP endpoint have the last word. It answers with the same error if the
      // session is really gone.
      this.#demandCheck(session, 'reconnect');
    } else if (error) {
      this.#fail(error);
    }
  }

  #onMessage(session: Session, message: ServerMessage): void {
    session.lastMessageAt = Date.now();
    if (message.type === 'ping') return;
    const complete = message.type !== 'changed';
    if (message.type === 'ready') {
      // From now on, confirmations hold until a change is announced. Those from before the
      // connection have to be renewed by this message first.
      for (const slot of this.#slots.values()) {
        if (slot.confirmedAt < session.greetedAt) slot.confirmedAt = 0;
      }
      this.#setConnection(session, 'connected');
    }

    const outdated: string[] = [];
    const recheck: Slot[] = [];
    for (const slot of this.#slots.values()) {
      const version = Object.hasOwn(message.versions, slot.name)
        ? message.versions[slot.name]!
        : undefined;
      if (!slot.tracked) {
        // Remember it, in case an older copy turns up in storage when somebody asks for it.
        if (version !== undefined) slot.target = version;
        continue;
      }
      if (version === undefined) {
        // Absent from a complete list: withdrawn, or access was revoked.
        if (complete && !slot.unavailable) {
          slot.confirmedAt = 0;
          recheck.push(slot);
        }
        continue;
      }
      if (slot.unavailable) {
        recheck.push(slot);
        continue;
      }
      const relation = slot.entry ? compareVersions(version, slot.entry.version) : 'incomparable';
      if (relation === 'same') {
        slot.confirmedAt = Math.max(slot.confirmedAt, session.greetedAt);
        if (complete) slot.error = null;
      } else if (relation === 'older') {
        // Either overtaken by a request, or the server is behind. Then ask what is going on.
        if (complete && slot.confirmedAt === 0) recheck.push(slot);
      } else if (this.#expect(session, slot, version, !complete)) {
        outdated.push(slot.name);
      }
      this.#publish(slot);
    }
    this.#publishAll();
    this.#emit({
      type: 'notification',
      kind: message.type,
      versions: message.versions,
      outdated: [...outdated, ...recheck.map((slot) => slot.name)],
    });

    const reason: SyncReason = complete
      ? message.type === 'ready'
        ? 'reconnect'
        : 'access'
      : 'notification';
    if (recheck.length > 0) this.#demandCheck(session, reason, recheck);
    if (outdated.length > 0) {
      const { notification, jitter } = this.#timing;
      this.#flush(session, complete ? 0 : notification + Math.random() * jitter);
    }
  }

  /** Notes that a version exists. Returns `false` if that was known already. */
  #expect(session: Session, slot: Slot, version: string, announced: boolean): boolean {
    if (slot.target !== null) {
      const relation = compareVersions(version, slot.target);
      if (relation === 'same' || relation === 'older') return false;
    }
    slot.target = version;
    slot.announced ||= announced;
    slot.announcedAt ??= Date.now();
    this.#demand(session, slot, { target: version }, announced ? 'notification' : 'reconnect');
    this.#publish(slot);
    return true;
  }

  #setConnection(session: Session, state: ConnectionState, retryInMs: number | null = null): void {
    if (session.connection === state) return;
    const wasConnected = session.connection === 'connected';
    session.connection = state;
    this.#emit({ type: 'connection', state, retryInMs });
    // The interval only depends on whether there is a connection. Starting it again with every
    // attempt to connect would keep it from ever running out while the attempts fail, which
    // is exactly when polling is all there is.
    if (wasConnected !== (state === 'connected')) this.#schedulePoll(session);
    this.#armExpiry(session);
    this.#publishAll();
  }

  #onTabMessage(message: TabMessage): void {
    const session = this.#session;
    if (!session || session.context !== message.context) return;
    if (message.type === 'deactivated') {
      this.#end(session, 'tab', false);
      return;
    }
    if (!Array.isArray(message.names)) return;
    const slots = message.names
      .map((name) => this.#slots.get(name))
      .filter((slot) => slot !== undefined && slot.tracked);
    if (message.type === 'removed') {
      this.#demandCheck(session, 'tab', slots as Slot[]);
      return;
    }
    // Stored by another tab, withdrawn here: either access is back or that answer was late.
    // Only the server can tell.
    const withdrawn = (slots as Slot[]).filter((slot) => slot.unavailable);
    if (withdrawn.length > 0) this.#demandCheck(session, 'tab', withdrawn);
    void this.#storage
      .inspect(
        session.context,
        slots.map((slot) => slot!.name),
      )
      .then(({ metas }) => (this.#session === session ? this.#adopt(session, metas) : undefined));
  }

  // -- Timers ---------------------------------------------------------------------------------------------------

  #schedulePoll(session: Session): void {
    clearTimeout(session.pollTimer);
    const { revalidate, fallback } = this.#timing;
    const interval = session.connection === 'connected' ? revalidate : fallback;
    if (interval <= 0 || !this.#isActive(session)) return;
    session.pollTimer = setTimeout(() => {
      // Hidden tabs stay quiet. They check as soon as the user returns.
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!hidden) this.#demandCheck(session, 'interval');
      this.#schedulePoll(session);
    }, interval);
  }

  #isConfirmed = (slot: Slot): boolean => {
    if (slot.confirmedAt === 0 || slot.target !== null) return false;
    if (this.#session?.connection === 'connected') return true;
    const age = Date.now() - slot.confirmedAt;
    return age >= 0 && age < this.#timing.ttl;
  };

  /** Confirmations lapse without any event, so somebody has to look at the clock. */
  #armExpiry(session: Session): void {
    clearTimeout(session.expiryTimer);
    if (session.connection === 'connected' || this.#session !== session) return;
    const now = Date.now();
    const deadlines = [...this.#slots.values()]
      .filter((slot) => slot.entry && this.#isConfirmed(slot))
      .map((slot) => slot.confirmedAt + this.#timing.ttl - now);
    if (deadlines.length === 0) return;
    session.expiryTimer = setTimeout(
      () => {
        this.#publishAll();
        this.#armExpiry(session);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, Math.min(...deadlines)) + 1),
    );
  }

  // -- Publishing --------------------------------------------------------------------------------------------------

  /**
   * Runs `change` and calls listeners only afterwards. Listeners may do anything, including
   * signing the user out. They must never find a half-updated client, and the code that
   * updates it must never continue in a context that has ended in the meantime.
   */
  #batch(change: () => void): void {
    this.#batchDepth += 1;
    try {
      change();
    } finally {
      this.#batchDepth -= 1;
      if (this.#batchDepth === 0) {
        for (let next = this.#queue.shift(); next; next = this.#queue.shift()) next();
      }
    }
  }

  #later(call: () => void): void {
    this.#queue.push(call);
    if (this.#batchDepth === 0) this.#batch(() => undefined);
  }

  #publish(slot: Slot): void {
    const next = slot.describe(this.#session !== null, this.#isConfirmed);
    if (sameShallow(slot.state, next)) return;
    slot.state = next;
    // A listener may cause another change. Everybody has seen that one by the time the loop
    // continues, and showing the older state now would bring back what is gone.
    const isLatest = () => slot.state === next;
    this.#later(() => {
      for (const watcher of [...slot.watchers]) watcher();
      notify(slot.listeners, next, isLatest);
    });
    this.#reportReady();
    this.#publishStatus();
  }

  #publishAll(): void {
    for (const slot of this.#slots.values()) this.#publish(slot);
    this.#reportReady();
    this.#publishStatus();
  }

  #reportReady(): void {
    const session = this.#session;
    if (!session?.isHydrated || session.readyReported || !this.#isReady()) return;
    session.readyReported = true;
    this.#emit({
      type: 'ready',
      durationMs: Date.now() - session.startedAt,
      fromCache: !session.usedNetwork,
    });
  }

  #isReady(): boolean {
    return [...this.#slots.values()].every(
      ({ options, state }) =>
        !options.preload || state.status === 'ready' || state.status === 'unavailable',
    );
  }

  #publishStatus(): void {
    const next = this.#describeStatus();
    if (sameShallow(this.#status, next)) return;
    this.#status = next;
    this.#later(() => notify(this.#statusListeners, next, () => this.#status === next));
  }

  #describeStatus(): SyncStatus {
    const session = this.#session;
    const slots = [...this.#slots.values()].filter((slot) => slot.tracked);
    return {
      context: session?.context ?? null,
      connection: session?.connection ?? 'off',
      syncing: session?.running ?? false,
      ready: session !== null && this.#isReady(),
      confirmed:
        session !== null &&
        slots.every((slot) => slot.unavailable || slot.state.freshness === 'confirmed'),
      storage: this.#storage.kind,
      suspended: session?.suspended ?? false,
      lastError: this.#lastError,
    };
  }

  #fail(error: SynclithError): void {
    this.#lastError = error;
    this.#emit({ type: 'error', error });
  }

  #emit(event: SynclithEventInput): void {
    this.#metrics.record(event);
    if (this.#eventListeners.size === 0) return;
    const reported = { ...event, at: Date.now() };
    this.#later(() => notify(this.#eventListeners, reported));
  }

  // -- Helpers --------------------------------------------------------------------------------------------------------

  #slot(name: string): Slot {
    const slot = this.#slots.get(name);
    if (!slot) throw new TypeError(`Unknown dataset "${name}". Add it to the "datasets" option.`);
    return slot;
  }

  #names(filter: (slot: Slot) => boolean): Name<D>[] {
    return [...this.#slots.values()].filter(filter).map((slot) => slot.name as Name<D>);
  }

  #isActive(session: Session): boolean {
    return this.#session === session && !session.suspended;
  }

  #require(): Session {
    if (!this.#session) {
      throw new SynclithError('deactivated', 'No active context. Call activate() after sign-in.');
    }
    return this.#session;
  }

  #assertCurrent(session: Session): void {
    if (this.#session !== session) {
      throw new SynclithError('deactivated', 'The context was closed');
    }
  }
}

const sessionEnded = () => new SynclithError('unauthorized', 'The session has ended');

function newCheck(reason: SyncReason): Demand {
  return { check: Date.now(), target: null, force: false, reasons: new Set([reason]) };
}

function merge(demands: Map<string, Demand>, name: string, demand: Demand): void {
  const existing = demands.get(name);
  if (!existing) {
    demands.set(name, { ...demand, reasons: new Set(demand.reasons) });
    return;
  }
  existing.force ||= demand.force;
  existing.target = demand.target ?? existing.target;
  if (demand.check !== null) existing.check = Math.max(existing.check ?? 0, demand.check);
  for (const reason of demand.reasons) existing.reasons.add(reason);
}

/** A faulty listener must not interrupt synchronization or starve the other listeners. */
function notify<T>(
  listeners: ReadonlySet<Listener<T>>,
  value: T,
  isLatest: () => boolean = () => true,
): void {
  for (const listener of [...listeners]) {
    if (!isLatest()) return;
    // An earlier listener may have removed this one.
    if (!listeners.has(listener)) continue;
    try {
      listener(value);
    } catch (error) {
      if (typeof reportError === 'function') reportError(error);
      else console.error(error);
    }
  }
}

function defaultTransport(options: Partial<HttpTransportOptions>): Transport {
  if (!options.baseUrl) throw new TypeError('Either "baseUrl" or "transport" is required');
  return httpTransport({ ...options, baseUrl: options.baseUrl });
}

function chooseChannel<D extends object>(options: SynclithOptions<D>): Channel | null {
  const { channel, baseUrl } = options;
  if (channel === false) return null;
  if (typeof channel === 'function') return channel;
  const url = channel?.url ?? (baseUrl ? `${baseUrl.replace(/\/$/, '')}/events` : undefined);
  return url === undefined ? null : webSocketChannel({ ...channel, url });
}

function chooseStorage(
  storage: 'indexeddb' | 'memory' | CacheStorage | undefined,
  namespace: string,
): CacheStorage {
  if (typeof storage === 'object') return storage;
  if (storage === 'memory' || typeof indexedDB === 'undefined') return new MemoryStorage();
  return new IndexedDbStorage(`synclith:${namespace}`);
}
