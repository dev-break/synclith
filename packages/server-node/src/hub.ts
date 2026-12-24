import { AsyncLocalStorage } from 'node:async_hooks';
import type { SynclithServer, View } from './core.js';
import { SynclithError } from './errors.js';
import type { Awaitable, Snapshot } from './store.js';
import { accessKey, ALL_PARTITIONS, partitionKey } from './store.js';
import { Signal, within } from './time.js';

/*
 * Notifications are never produced by application code. The hub watches the version store and
 * tells each connection which versions differ from those it was told before. Two properties
 * follow:
 *
 * - Only committed state is visible to the hub, so a transaction that is open or rolled back
 *   cannot cause a notification.
 * - Every process looks at the same store, so a change committed anywhere reaches the clients
 *   of every process without a message broker.
 */

type VersionMap = Readonly<Record<string, string>>;

/** All versions the client may see. */
interface Listing<T extends string> {
  readonly type: T;
  readonly protocol: 1;
  /** Seconds. */
  readonly heartbeat: number;
  readonly versions: VersionMap;
}

/** What a connection sends. See `docs/protocol.md`. */
export type ServerMessage =
  | Listing<'ready'>
  | Listing<'manifest'>
  | { readonly type: 'changed'; readonly versions: VersionMap }
  | { readonly type: 'ping' };

/** Delivers one message. A promise that settles late slows this connection down, no other. */
export type Send = (message: ServerMessage) => Awaitable<unknown>;

/** Returns the current principal, or nothing once the credentials are no longer valid. */
export type Reauthenticate<P> = () => Awaitable<P | null | undefined>;

export type ConnectionEnd =
  /** `close()` was called. */
  | 'closed'
  /** The credentials are no longer valid, or belong to somebody else. */
  | 'revoked'
  /** Messages could not be delivered, or versions not be read. */
  | 'failed';

/** What a dataset is for one principal. */
export interface Resolved {
  readonly dataset: object;
  readonly view: View;
  readonly scopeDigest: string;
  versionIn(snapshot: Snapshot): string;
}

const SEND_TIMEOUT_MS = 10_000;
/** Time until the next attempt to hear of changes in other processes. */
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 60_000;
/** A connection to the database that is silently gone would otherwise stop all notifications. */
export const READ_TIMEOUT_MS = 10_000;

/**
 * One attached client.
 *
 * The outbox holds at most one version per dataset. A client that reads slowly receives fewer
 * and more recent messages instead of a backlog that keeps growing.
 */
export class Connection<P> {
  readonly identity: string;
  /** Settles when nothing is sent any more, whatever the reason. It is never rejected. */
  readonly closed: Promise<ConnectionEnd>;
  principal: P;

  readonly #hub: Hub<P>;
  readonly #transport: Send;
  readonly #reauthenticate: Reauthenticate<P> | undefined;
  readonly #wake = new Signal();
  #outbox = new Map<string, string>();
  #announced = new Map<string, string>();
  #accessRevision: number | null = null;
  /** Permissions or datasets have changed. The client gets a new list, whatever comes out. */
  #recheckAccess = false;
  /** They may have changed. The client gets a new list only if it is another one. */
  #verifyAccess = false;
  #authenticatedAt = performance.now();
  /**
   * When this connection has read the versions, in ticks of the hub. `null` while it reads. Only
   * a poll that began later can know more.
   */
  #readAt: number | null = null;
  #isUnchecked = true;
  #missedNews = false;
  #resolved: ReadonlyMap<string, Resolved>;
  #end: ConnectionEnd | null = null;
  #settle!: (end: ConnectionEnd) => void;

  /** @internal Use `sync.connect()`. */
  constructor(
    hub: Hub<P>,
    principal: P,
    send: Send,
    reauthenticate: Reauthenticate<P> | undefined,
  ) {
    this.#hub = hub;
    this.#transport = send;
    this.#reauthenticate = reauthenticate;
    this.#resolved = hub.sync.resolve(principal);
    this.principal = principal;
    this.identity = hub.sync.identity(principal);
    this.closed = new Promise((resolve) => (this.#settle = resolve));
  }

  /** Stops deliveries. Call it when the client is gone. */
  close(): void {
    this.#finish('closed');
  }

  /** Sends a message of your own. Notifications are sent without it, this is for diagnostics. */
  async send(message: ServerMessage): Promise<void> {
    await within(SEND_TIMEOUT_MS, this.#transport(message), 'The client does not accept messages');
  }

  /** @internal */
  partitions(): Set<string> {
    const keys = new Set([ALL_PARTITIONS, accessKey(this.identity)]);
    for (const { view } of this.#resolved.values()) keys.add(partitionKey(view.partition));
    return keys;
  }

  /** @internal */
  registryChanged(): void {
    // What the datasets are now is looked up together with the principal.
    this.#recheckAccess = true;
    this.#wake.set();
  }

  /** @internal */
  get isReading(): boolean {
    return this.#readAt === null;
  }

  /** @internal Whether no poll has been compared with what this connection has read itself. */
  get isUnchecked(): boolean {
    return this.#isUnchecked;
  }

  /**
   * @internal Whether a poll of these partitions that began at `startedAt` can tell this client
   * anything. If the client has read the versions later, or belongs to a partition that is missing
   * there, it would be told an older version than the one it has.
   */
  isCoveredBy(partitions: ReadonlySet<string>, startedAt: number): boolean {
    return (
      this.#readAt !== null &&
      this.#readAt < startedAt &&
      [...this.partitions()].every((key) => partitions.has(key))
    );
  }

  /** @internal */
  askAgainWhenDone(): void {
    this.#missedNews = true;
  }

  /** @internal Queues whatever differs from what this client already knows. */
  observe(snapshot: Snapshot): void {
    this.#isUnchecked = false;
    const accessRevision = snapshot.count(accessKey(this.identity), '');
    if (this.#accessRevision !== null && accessRevision !== this.#accessRevision) {
      this.#recheckAccess = true;
    }
    this.#accessRevision = accessRevision;
    for (const [name, version] of this.#versionsIn(snapshot)) {
      // What is still waiting for a slow client may be outdated by now.
      if (this.#announced.get(name) === version) this.#outbox.delete(name);
      else this.#outbox.set(name, version);
    }
    this.#wakeIfNeeded();
  }

  /** @internal Sends notifications until the client is gone or loses access. */
  async run(): Promise<void> {
    const { sync, heartbeatIntervalMs, reauthenticateIntervalMs } = this.#hub;
    try {
      await this.#announceAll('ready');
      while (this.#end === null) {
        const expiresIn = this.#authenticatedAt + reauthenticateIntervalMs - performance.now();
        await this.#wake.wait(Math.max(0, Math.min(heartbeatIntervalMs, expiresIn)));
        if (this.#end !== null) return;
        this.#wake.clear();

        const isDue = performance.now() - this.#authenticatedAt >= reauthenticateIntervalMs;
        if (
          (this.#recheckAccess || this.#verifyAccess || isDue) &&
          (await this.#refreshPrincipal())
        ) {
          await this.#announceAll('manifest');
          continue;
        }
        if (this.#end !== null) return;

        if (this.#outbox.size > 0) {
          const versions = this.#outbox;
          this.#outbox = new Map();
          for (const [name, version] of versions) this.#announced.set(name, version);
          await this.send({ type: 'changed', versions: Object.fromEntries(versions) });
          sync.metrics.record('notifications_sent', 1, { datasets: versions.size });
        } else {
          await this.send({ type: 'ping' });
        }
      }
    } catch (error) {
      if (this.#end !== null) return;
      // The transport is gone or too slow, or the database is. The client reconnects and
      // compares versions, so nothing has to be repeated or stored here.
      sync.metrics.record('notifications_failed', 1, { error });
      this.#finish('failed');
    }
  }

  async #announceAll(type: 'ready' | 'manifest'): Promise<void> {
    if (this.#end !== null) return;
    // Reading happens after the connection was registered with the hub. A commit is either
    // visible to this read or found by a poll that begins later, it cannot fall in between.
    this.#outbox.clear();
    this.#readAt = null;
    this.#isUnchecked = true;
    const snapshot = await this.#hub.read(this.partitions());
    if (this.#end !== null) return;
    this.#readAt = this.#hub.tick();
    if (this.#missedNews) {
      this.#missedNews = false;
      this.#hub.lookAgain();
    }
    const accessRevision = snapshot.count(accessKey(this.identity), '');
    if (this.#accessRevision !== null && this.#accessRevision !== accessRevision) {
      // Changed again after the principal was looked up, which may therefore be outdated.
      this.#recheckAccess = true;
    }
    // For the same reason, but the time of the first look is not known. If the permissions of
    // this identity have never changed, they have not changed since then either.
    if (type === 'ready' && accessRevision > 0) this.#verifyAccess = true;
    this.#accessRevision = accessRevision;
    this.#announced = this.#versionsIn(snapshot);
    this.#wakeIfNeeded();
    await this.send({
      type,
      protocol: 1,
      heartbeat: this.#hub.heartbeatIntervalMs / 1000,
      versions: Object.fromEntries(this.#announced),
    });
  }

  /** Authenticates again. Returns whether anything the client sees has changed. */
  async #refreshPrincipal(): Promise<boolean> {
    // Reset first: permissions may change once more while authentication is running.
    const recheck = this.#recheckAccess;
    this.#recheckAccess = false;
    this.#verifyAccess = false;
    this.#authenticatedAt = performance.now();
    const { sync } = this.#hub;
    if (this.#reauthenticate) {
      let principal: P | null | undefined;
      try {
        principal = await this.#reauthenticate();
      } catch (error) {
        // The connection ends, and the client comes back. But somebody should know why.
        sync.report(error, 'the credentials of a connection could not be checked again');
        throw error;
      }
      if (this.#end !== null) return false;
      if (isNobody(principal) || sync.identity(principal) !== this.identity) {
        sync.metrics.record('connections_revoked');
        this.#finish('revoked');
        return false;
      }
      this.principal = principal;
    }
    const before = this.#resolved;
    this.#resolved = sync.resolve(this.principal);
    return recheck || !isSameSelection(before, this.#resolved);
  }

  #versionsIn(snapshot: Snapshot): Map<string, string> {
    return new Map([...this.#resolved].map(([name, item]) => [name, item.versionIn(snapshot)]));
  }

  #wakeIfNeeded(): void {
    if (this.#outbox.size > 0 || this.#recheckAccess || this.#verifyAccess) this.#wake.set();
  }

  #finish(end: ConnectionEnd): void {
    if (this.#end !== null) return;
    this.#end = end;
    this.#wake.set();
    this.#hub.disconnect(this);
    this.#settle(end);
  }
}

/**
 * Whether authentication has found nobody. `cookie && lookup(cookie)` is `''` without a cookie, and
 * that must not count as somebody.
 */
export function isNobody(principal: unknown): principal is null | undefined | false | '' {
  return principal === null || principal === undefined || principal === false || principal === '';
}

function isSameSelection(
  a: ReadonlyMap<string, Resolved>,
  b: ReadonlyMap<string, Resolved>,
): boolean {
  return (
    a.size === b.size &&
    [...a].every(([name, { dataset, scopeDigest }]) => {
      const other = b.get(name);
      return other?.dataset === dataset && other.scopeDigest === scopeDigest;
    })
  );
}

export interface HubOptions {
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly reauthenticateIntervalMs: number;
  /** 0 disables audits. */
  readonly auditIntervalMs: number;
  readonly auditRepair: boolean;
}

/** @internal Watches the store on behalf of all connections of this process. */
export class Hub<P> {
  readonly sync: SynclithServer<P>;
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly reauthenticateIntervalMs: number;
  readonly connections = new Set<Connection<P>>();
  readonly #auditIntervalMs: number;
  readonly #auditRepair: boolean;
  /** Exists only while somebody is connected, so nothing has to be started or stopped. */
  #watcher: Signal | null = null;
  #hasNews = false;
  /** Ends listening when everybody has left. */
  #listening: AbortController | null = null;
  readonly #everybodyLeft = new Signal();
  #isAuditing = false;
  /**
   * Calls a function in the context in which the server was created, instead of the one of whoever
   * happens to connect first. Loaders would otherwise run with the tenant, the trace or the session
   * that an application keeps there.
   */
  readonly #outside = AsyncLocalStorage.snapshot();
  #last: { readonly snapshot: Snapshot; readonly partitions: ReadonlySet<string> } | null = null;
  /** Orders what happens in this process. Clocks can stand still or go back. */
  #ticks = 0;

  constructor(sync: SynclithServer<P>, options: HubOptions) {
    this.sync = sync;
    this.pollIntervalMs = options.pollIntervalMs;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
    this.reauthenticateIntervalMs = options.reauthenticateIntervalMs;
    this.#auditIntervalMs = options.auditIntervalMs;
    this.#auditRepair = options.auditRepair;
  }

  /** The set of datasets has changed while clients are connected. */
  registryChanged(): void {
    for (const connection of this.connections) connection.registryChanged();
  }

  /** Polls as soon as possible, because somebody knows that there is news. */
  wake(): void {
    this.#hasNews = true;
    this.#watcher?.set();
  }

  /** The same for the hub itself, which wants to look again without knowing any news. */
  lookAgain(): void {
    this.#watcher?.set();
  }

  tick(): number {
    this.#ticks += 1;
    return this.#ticks;
  }

  async read(partitions: ReadonlySet<string>): Promise<Snapshot> {
    const reading = this.sync.store.read(partitions);
    return within(READ_TIMEOUT_MS, reading, 'The version store does not answer');
  }

  connect(principal: P, send: Send, reauthenticate?: Reauthenticate<P>): Connection<P> {
    const connection = new Connection(this, principal, send, reauthenticate);
    this.connections.add(connection);
    this.sync.metrics.record('connections_opened');
    if (!this.#watcher) {
      this.#watcher = new Signal();
      this.#hasNews = false;
      this.#last = null;
      void this.#watch(this.#watcher);
      if (this.sync.store.listen) {
        const listening = new AbortController();
        this.#listening = listening;
        void this.#outside(() => this.#listen(listening.signal));
      }
    }
    this.#everybodyLeft.clear();
    if (this.#auditIntervalMs > 0 && !this.#isAuditing) void this.#outside(() => this.#audit());
    void connection.run();
    return connection;
  }

  disconnect(connection: Connection<P>): void {
    if (!this.connections.delete(connection)) return;
    this.sync.metrics.record('connections_closed');
    if (this.connections.size > 0) return;
    const watcher = this.#watcher;
    this.#watcher = null;
    watcher?.set();
    this.#listening?.abort();
    this.#listening = null;
    this.#everybodyLeft.set();
  }

  async #watch(signal: Signal): Promise<void> {
    let patience = this.pollIntervalMs;
    while (this.#watcher === signal) {
      await signal.wait(patience);
      if (this.#watcher !== signal) return;
      signal.clear();
      const hasNews = this.#hasNews;
      this.#hasNews = false;
      patience = this.pollIntervalMs;
      try {
        await this.#poll(signal, hasNews);
      } catch (error) {
        if (this.#watcher !== signal) return;
        // What somebody has reported does not have to wait for a rare poll.
        this.#hasNews ||= hasNews;
        patience = Math.min(patience, FIRST_RETRY_MS);
        // Typically the database being unavailable for a moment. Clients keep their data, and
        // the next poll that succeeds catches up.
        this.sync.metrics.record('poll_failures');
        this.sync.report(error, 'the version store could not be read');
      }
    }
  }

  /**
   * Looks at the store as soon as another process says that it has changed something. Polling goes
   * on. It finds what was committed while nobody could be heard.
   */
  async #listen(signal: AbortSignal): Promise<void> {
    const hasEnded = new Signal();
    signal.addEventListener('abort', () => hasEnded.set(), { once: true });
    const onSignal = () => {
      if (signal.aborted) return;
      this.sync.metrics.record('signals');
      this.wake();
    };
    let delay = FIRST_RETRY_MS;
    while (!signal.aborted) {
      const beganAt = performance.now();
      try {
        await this.sync.store.listen!(onSignal, signal);
        if (!signal.aborted) throw new SynclithError('The version store has stopped listening');
      } catch (error) {
        if (signal.aborted) return;
        this.sync.metrics.record('listen_failures');
        this.sync.report(
          error,
          'changes in other processes are not heard of at once, only with the next poll',
        );
      }
      if (performance.now() - beganAt > LAST_RETRY_MS) delay = FIRST_RETRY_MS;
      await hasEnded.wait(delay);
      delay = Math.min(2 * delay, LAST_RETRY_MS);
    }
  }

  /** Audits while somebody is connected. When nobody is left, it begins nothing new. */
  async #audit(): Promise<void> {
    this.#isAuditing = true;
    while (this.connections.size > 0) {
      let delay = this.#auditIntervalMs;
      try {
        const isWanted = () => this.connections.size > 0;
        delay = await this.sync.auditDue(this.#auditIntervalMs, this.#auditRepair, isWanted);
      } catch (error) {
        this.sync.metrics.record('audit_failures');
        this.sync.report(error, 'the datasets could not be audited');
      }
      await this.#everybodyLeft.wait(delay);
    }
    this.#isAuditing = false;
  }

  async #poll(watcher: Signal, hasNews: boolean): Promise<void> {
    const startedAt = this.tick();
    const partitions = new Set<string>();
    for (const connection of this.connections) {
      for (const key of connection.partitions()) partitions.add(key);
    }
    const snapshot = await this.read(partitions);
    // Everybody has left in the meantime, and those who are here now have a watcher of their own.
    if (this.#watcher !== watcher) return;
    this.sync.metrics.record('polls');
    const last = this.#last;
    const hasChanged = last === null || !snapshot.equals(last.snapshot);
    // Not only because somebody new is here, whose partition nobody has asked for before.
    // And not only because of that: a partition may have changed just before somebody asked for it
    // the first time.
    const isNews = hasNews || last === null || snapshot.differsIn(last.partitions, last.snapshot);
    this.#last = { snapshot, partitions };
    let isMissing = false;
    for (const connection of [...this.connections]) {
      if (connection.isCoveredBy(partitions, startedAt)) {
        if (hasChanged || connection.isUnchecked) connection.observe(snapshot);
      } else if (isNews) {
        // It knows more than this poll in one respect, and may know less in another. Without
        // news, the next regular poll is soon enough to find out.
        if (connection.isReading) connection.askAgainWhenDone();
        else isMissing = true;
      }
    }
    if (isMissing) this.lookAgain();
  }
}
