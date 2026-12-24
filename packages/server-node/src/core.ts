import { timingSafeEqual } from 'node:crypto';
import { hasChanged } from './audit.js';
import { copyOf, digest } from './digest.js';
import {
  byCodePoint,
  ContextMismatchError,
  ProtocolError,
  StaleReferenceError,
  SynclithError,
} from './errors.js';
import type { Connection, Reauthenticate, Resolved, Send } from './hub.js';
import { Hub, READ_TIMEOUT_MS } from './hub.js';
import type { ErrorHook, EventHook } from './metrics.js';
import { Metrics, reportToConsole, runHook } from './metrics.js';
import type { Awaitable, RevisionKey, Snapshot, VersionStore } from './store.js';
import { accessKey, ALL_PARTITIONS, MemoryVersionStore, partitionKey } from './store.js';
import { timerMs, within } from './time.js';
import { formatVersion, parseVersion, relationOf } from './version.js';

export const PROTOCOL_VERSION = 1;
export const MAX_DATASETS_PER_REQUEST = 500;

/**
 * Time until an audit loads something again that seems to have changed. Data that contains the
 * current time is another one by then, and therefore no proof.
 */
const AUDIT_PAUSE_MS = 1100;
/** Time until an audit gives up on a loader. */
const AUDIT_LOAD_TIMEOUT_MS = 60_000;
/** An audit calls no more loaders while so many have not returned to it. */
const MAX_STUCK_LOADERS = 2;

/**
 * The audience a payload is produced for.
 *
 * Loaders receive a view and never the principal. Whatever the data depends on therefore has to
 * be declared through `partition` and `scope`, which are part of the version. A loader cannot
 * return data of one user under a version that others share.
 */
export interface View {
  readonly dataset: string;
  readonly partition: string | null;
  /** Whatever `scope` returned. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only the application knows
  readonly scope: any;
}

/** Ids as databases return them. */
export type Identifier = string | number | bigint;

/** Returns the data: anything that can be written as JSON. */
export type Loader = (view: View) => unknown;

export interface DatasetDefinition<P> {
  /** Loads the data for a view. A failure affects only this dataset. */
  load: Loader;
  /** Increase it when the structure of the data changes. Default: 1. */
  schema?: number;
  /**
   * Splits the dataset into parts with versions of their own, typically by tenant. A change in
   * one of them is invisible to the others.
   */
  partition?: (principal: P) => Identifier;
  /**
   * What else the data depends on: a role, a set of permissions, the id of a user. JSON or a
   * `Set`. Another scope means another version.
   */
  scope?: (principal: P) => unknown;
  /** Returns `false` for principals who must not even know about the dataset. */
  access?: (principal: P) => boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- decided by the store
export interface SynclithServerOptions<P, Tx = any, Own = Tx> {
  /** Where revisions live. Default: memory of the process. */
  store?: VersionStore<Tx, Own>;
  /**
   * Stable identity of a principal, for example `${user.orgId}:${user.id}`. Caches of browsers
   * are kept apart by it, so it has to include the tenant.
   */
  identify: (principal: P) => Identifier;
  /**
   * Key for the digests that browsers get to see. Set it whenever identities or scopes can be
   * guessed. All servers behind one address need the same.
   */
  secret?: string | Uint8Array;
  /** Serialized datasets kept in memory. They are keyed by version, so they never expire. Default: 256. */
  payloadCacheSize?: number;
  /** Loaders running at the same time. Default: 8. */
  maxConcurrentLoads?: number;
  /**
   * How often the version store is read while clients are connected. Limits how long changes
   * committed by other processes take. Default: 1 second.
   */
  pollIntervalMs?: number;
  /** Something is sent at least this often. Default: 20 seconds. */
  heartbeatIntervalMs?: number;
  /** Credentials of a connection are checked again after this time. Default: 60 seconds. */
  reauthenticateIntervalMs?: number;
  /**
   * Time after which everything in memory is audited again while clients are connected, see
   * `audit()`. Default: 0, which disables that.
   */
  auditIntervalMs?: number;
  /** Whether these audits create a new version for what they find. Default: `false`. */
  auditRepair?: boolean;
  /** Receives every metric, for Prometheus, StatsD or OpenTelemetry. */
  onEvent?: EventHook;
  /** Receives errors that nobody waits for, for example of a loader. Default: `console.error`. */
  onError?: ErrorHook;
}

interface Dataset<P> {
  /** Another one if a dataset is registered again under the same name. */
  readonly id: number;
  readonly name: string;
  readonly load: Loader;
  readonly schema: number;
  readonly partition: DatasetDefinition<P>['partition'];
  readonly scope: DatasetDefinition<P>['scope'];
  readonly access: DatasetDefinition<P>['access'];
}

interface ResolvedDataset<P> extends Resolved {
  readonly dataset: Dataset<P>;
}

/** What is delivered from memory, and everything needed to load it again. */
interface Payload<P> {
  readonly item: ResolvedDataset<P>;
  readonly version: string;
  readonly data: string;
  /** When it was loaded or audited last. */
  checkedAt: number;
}

/** Creates the entry point of the library. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- decided by the store
export function createSynclithServer<P, Tx = any, Own = Tx>(
  options: SynclithServerOptions<P, Tx, Own>,
): SynclithServer<P, Tx, Own> {
  return new SynclithServer(options);
}

/**
 * Datasets, their versions and who may see them. It knows nothing about HTTP or a framework.
 *
 * `P` is the application's own principal: a user, the claims of a token. The library never looks
 * inside, it only passes it on to your functions. The other types come from the version store.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- for code that does not care
export class SynclithServer<P, Tx = any, Own = Tx> {
  readonly store: VersionStore<Tx, Own>;
  readonly metrics: Metrics;
  /** @internal */
  readonly report: ErrorHook;
  readonly #identify: SynclithServerOptions<P>['identify'];
  readonly #secret: string | Uint8Array;
  readonly #datasets = new Map<string, Dataset<P>>();
  #registrations = 0;
  readonly #payloads = new Map<string, Payload<P>>();
  readonly #payloadCacheSize: number;
  readonly #loading = new Map<string, Promise<string>>();
  /**
   * One audit at a time. Looking for mistakes must not cost more than a few connections, whatever
   * happens.
   */
  readonly #auditing = new Slots(1);
  /**
   * Views whose loader has not returned to an audit yet, with the names of the datasets. Not whole
   * datasets: a large tenant may be slow, and a small one is not.
   */
  readonly #stuck = new Map<string, string>();
  readonly #slots: Slots;
  readonly #hub: Hub<P>;

  constructor(options: SynclithServerOptions<P, Tx, Own>) {
    this.store = options.store ?? (new MemoryVersionStore() as VersionStore);
    this.report = guarded(options.onError ?? reportToConsole);
    this.metrics = new Metrics(options.onEvent, this.report);
    this.#identify = options.identify;
    this.#secret = options.secret ?? '';
    this.#payloadCacheSize = options.payloadCacheSize ?? 256;
    const auditIntervalMs = options.auditIntervalMs ?? 0;
    if (auditIntervalMs !== 0) {
      positive('auditIntervalMs', auditIntervalMs);
      this.#checkAudits(options.auditRepair ?? false);
    }
    this.#slots = new Slots(positive('maxConcurrentLoads', options.maxConcurrentLoads ?? 8));
    this.#hub = new Hub<P>(this, {
      pollIntervalMs: positive('pollIntervalMs', options.pollIntervalMs ?? 1000),
      heartbeatIntervalMs: timerMs(
        positive('heartbeatIntervalMs', options.heartbeatIntervalMs ?? 20_000),
      ),
      reauthenticateIntervalMs: positive(
        'reauthenticateIntervalMs',
        options.reauthenticateIntervalMs ?? 60_000,
      ),
      auditIntervalMs,
      auditRepair: options.auditRepair ?? false,
    });
  }

  // -- Registration ------------------------------------------------------------------------

  /**
   * Registers a dataset. A function alone is enough if the data is the same for everyone.
   *
   * ```ts
   * sync.dataset('countries', () => loadCountries());
   * sync.dataset('departments', {
   *   partition: (user) => user.orgId,
   *   load: ({ partition }) => loadDepartments(partition),
   * });
   * ```
   */
  dataset(name: string, definition: Loader | DatasetDefinition<P>): this {
    const { load, schema, partition, scope, access } =
      typeof definition === 'function'
        ? ({ load: definition } as DatasetDefinition<P>)
        : definition;
    if (!name || this.#datasets.has(name)) {
      throw new Error(`Dataset "${name}" is empty or already registered`);
    }
    if (typeof load !== 'function') throw new TypeError(`Dataset "${name}" has no loader`);
    if ((partition || scope) && load.length === 0) {
      throw new TypeError(
        `Dataset "${name}" declares a partition or a scope, so its loader has to accept a view`,
      );
    }
    if (schema !== undefined && !(Number.isInteger(schema) && schema >= 0 && schema < 1e9)) {
      throw new RangeError(`The schema of "${name}" has to be a whole number`);
    }
    this.#registrations += 1;
    const id = this.#registrations;
    this.#datasets.set(name, { id, name, load, schema: schema ?? 1, partition, scope, access });
    this.#hub.registryChanged();
    return this;
  }

  /** Withdraws a dataset at runtime. Connected clients delete their copies. */
  unregister(name: string): void {
    const { id } = this.#dataset(name);
    this.#datasets.delete(name);
    for (const key of this.#payloads.keys()) {
      if (key.startsWith(`${id} `)) this.#payloads.delete(key);
    }
    this.#hub.registryChanged();
  }

  get datasets(): readonly string[] {
    return [...this.#datasets.keys()];
  }

  // -- Changes -----------------------------------------------------------------------------

  /**
   * Records that datasets have changed, as part of the transaction that changes them. Pass what
   * your statements run on as `tx`. The new revision becomes visible if and only if the data does.
   *
   * Without `partition`, all partitions of a partitioned dataset count as changed. `null` means
   * the same: a row without a partition is shared by all of them.
   *
   * Returns a promise if the store does. With SQLite and in memory, it is done when it returns.
   */
  bump(
    names: string | readonly string[],
    options: { partition?: Identifier | null; tx?: Tx } = {},
  ): Awaitable<void> {
    const partition =
      options.partition === undefined || options.partition === null
        ? null
        : textOf(options.partition, 'The partition of bump()', true);
    const keys = new Map<string, RevisionKey>();
    for (const name of typeof names === 'string' ? [names] : names) {
      if (partition !== null && !this.#dataset(name).partition) {
        throw new Error(`Dataset "${name}" is not partitioned`);
      }
      keys.set(this.#dataset(name).name, { partition: partitionKey(partition), dataset: name });
    }
    return this.#record([...keys.values()], options.tx);
  }

  /**
   * Records that the permissions of one identity have changed. Its open connections are
   * authenticated again and told what they may see now. Clients without a connection find out
   * with their next request, because permissions are evaluated for each.
   */
  accessChanged(identity: Identifier, options: { tx?: Tx } = {}): Awaitable<void> {
    const key = accessKey(textOf(identity, 'The identity of accessChanged()'));
    return this.#record([{ partition: key, dataset: '' }], options.tx);
  }

  #record(keys: readonly RevisionKey[], tx: Tx | undefined): Awaitable<void> {
    // Inside of a transaction, this comes too early to find anything. The regular poll does, or
    // `transaction()`, which knows when the commit is through.
    return andThen(this.store.bump(inOrder(keys), tx), () => this.nudge());
  }

  /**
   * Runs `work` in a transaction of the store: commits when it is done, rolls back if it fails,
   * and announces changes right after the commit.
   *
   * ```ts
   * await sync.transaction(async (tx) => {
   *   await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
   *   await sync.bump('countries', { tx });
   * });
   * ```
   */
  transaction<T>(work: (tx: Own) => Awaitable<T>): Awaitable<T> {
    if (!this.store.transaction) {
      throw new TypeError('This version store does not run transactions');
    }
    return andThen(this.store.transaction(work), (result) => {
      this.nudge();
      return result;
    });
  }

  /** Looks for committed changes now instead of with the next poll. */
  nudge(): void {
    this.#hub.wake();
  }

  // -- Contexts and versions -----------------------------------------------------------------

  identity(principal: P): string {
    return textOf(this.#identify(principal), 'What identify() returns');
  }

  /**
   * Opaque key under which the browser stores the data of this principal. Return it from your
   * session endpoint and pass it to `client.activate()`.
   */
  contextKey(principal: P): string {
    return digest(this.#secret, ['context', this.identity(principal)]).slice(0, 32);
  }

  /** @internal Datasets the principal may see, and what each one is for them. */
  resolve(principal: P): Map<string, ResolvedDataset<P>> {
    const resolved = new Map<string, ResolvedDataset<P>>();
    for (const [name, dataset] of this.#datasets) {
      if (dataset.access && !decided(dataset.access(principal), name)) continue;
      const partition = dataset.partition
        ? textOf(dataset.partition(principal), `What partition() of "${name}" returns`, true)
        : null;
      const declared = dataset.scope?.(principal) ?? null;
      const scopeDigest =
        partition === null && declared === null
          ? '0'
          : digest(this.#secret, ['scope', name, partition, declared]).slice(0, 16);
      // A copy, because the application may change the original before the loader gets to see it.
      // The data would no longer be what the digest stands for, and others would receive it.
      const scope = copyOf(declared);
      const { schema } = dataset;
      resolved.set(name, {
        dataset,
        view: Object.freeze({ dataset: name, partition, scope }),
        scopeDigest,
        versionIn: (snapshot) =>
          formatVersion({
            epoch: snapshot.epoch,
            schema,
            scope: scopeDigest,
            revision: snapshot.revision(name, partition),
          }),
      });
    }
    return resolved;
  }

  async #readFor(resolved: Iterable<Resolved>): Promise<Snapshot> {
    const partitions = new Set([ALL_PARTITIONS]);
    for (const { view } of resolved) partitions.add(partitionKey(view.partition));
    return this.store.read(partitions);
  }

  /** Current version of every dataset available to the principal. */
  async versions(principal: P): Promise<Record<string, string>> {
    const resolved = this.resolve(principal);
    const snapshot = await this.#readFor(resolved.values());
    return Object.fromEntries(
      [...resolved].map(([name, item]) => [name, item.versionIn(snapshot)]),
    );
  }

  // -- Delivery --------------------------------------------------------------------------------

  /** One dataset as serialized JSON, or `null` if it is not available. */
  async fetch(principal: P, name: string): Promise<{ version: string; data: string } | null> {
    const item = this.resolve(principal).get(name);
    if (!item) return null;
    // The version is read before the data. If a change lands in between, the client gets newer
    // data under an older version and simply refreshes once more. The other way round, old data
    // would count as current, and nothing would repair it.
    const version = item.versionIn(await this.#readFor([item]));
    return { version, data: await this.#payload(item, version) };
  }

  /**
   * Compares the versions of a client with the current ones and serializes the answer. Every
   * requested dataset ends up in exactly one group:
   *
   * - `current`: the copy is up to date.
   * - `changed`: another version is current. Comes with the data, unless `includeData` is `false`.
   * - `ahead`: the client knows a newer revision than this server can see, for example because
   *   it reads from a replica that lags behind.
   * - `unavailable`: unknown, withdrawn or forbidden. The answer does not say which.
   * - `failed`: the loader failed. The others are not affected.
   */
  async sync(
    principal: P,
    known: Readonly<Record<string, string | null>>,
    options: { includeData?: boolean } = {},
  ): Promise<string> {
    const resolved = this.resolve(principal);
    const names = Object.keys(known);
    const requested = names.flatMap((name) => resolved.get(name) ?? []);
    const snapshot = await this.#readFor(requested);

    const current: string[] = [];
    const ahead: string[] = [];
    const changed: { item: ResolvedDataset<P>; version: string }[] = [];
    for (const item of requested) {
      const version = item.versionIn(snapshot);
      const theirs = parseVersion(known[item.dataset.name]);
      const relation = theirs ? relationOf(theirs, parseVersion(version)!) : 'incomparable';
      if (relation === 'same') current.push(item.dataset.name);
      else if (relation === 'newer') ahead.push(item.dataset.name);
      else changed.push({ item, version });
    }

    const failed: string[] = [];
    const entries: string[] = [];
    const describe = (name: string, version: string, data?: string) =>
      `${JSON.stringify(name)}:{"version":${JSON.stringify(version)}${data === undefined ? '' : `,"data":${data}`}}`;
    if (options.includeData ?? true) {
      const results = await Promise.allSettled(
        changed.map(({ item, version }) => this.#payload(item, version)),
      );
      for (const [index, { item, version }] of changed.entries()) {
        const result = results[index]!;
        if (result.status === 'rejected') failed.push(item.dataset.name);
        else entries.push(describe(item.dataset.name, version, result.value));
      }
    } else {
      for (const { item, version } of changed) entries.push(describe(item.dataset.name, version));
    }

    const unavailable = names.filter((name) => !resolved.has(name));
    this.metrics.record('sync_requests', 1, { datasets: names.length });
    for (const [metric, amount] of [
      ['datasets_current', current.length],
      ['datasets_changed', entries.length],
      ['datasets_ahead', ahead.length],
      ['datasets_unavailable', unavailable.length],
    ] as const) {
      if (amount > 0) this.metrics.record(metric, amount);
    }
    return (
      `{"protocol":${PROTOCOL_VERSION},"current":${JSON.stringify(current)},` +
      `"changed":{${entries.join(',')}},"ahead":${JSON.stringify(ahead)},` +
      `"unavailable":${JSON.stringify(unavailable)},"failed":${JSON.stringify(failed)}}`
    );
  }

  /** Checks the parsed body of a `POST /sync` and answers it. */
  async handleSync(principal: P, payload: unknown): Promise<string> {
    if (!isRecord(payload)) throw new ProtocolError('bad_request', 'Expected a JSON object.');
    this.checkClient(principal, payload);
    const { known } = payload;
    if (
      !isRecord(known) ||
      Object.keys(known).length > MAX_DATASETS_PER_REQUEST ||
      !Object.values(known).every((value) => value === null || typeof value === 'string')
    ) {
      throw new ProtocolError('bad_request', "'known' must map dataset names to versions.");
    }
    return this.sync(principal, known as Record<string, string | null>, {
      includeData: payload['data'] !== false,
    });
  }

  /** Refuses other versions of the protocol, and requests made for somebody else. */
  checkClient(principal: P, payload: Readonly<Record<string, unknown>>): void {
    if (payload['protocol'] !== PROTOCOL_VERSION) {
      throw new ProtocolError(
        'unsupported_protocol',
        `This server speaks protocol ${PROTOCOL_VERSION}.`,
      );
    }
    const theirs = Buffer.from(typeof payload['context'] === 'string' ? payload['context'] : '');
    const ours = Buffer.from(this.contextKey(principal));
    if (theirs.length !== ours.length || !timingSafeEqual(theirs, ours)) {
      this.metrics.record('context_mismatches');
      throw new ContextMismatchError();
    }
  }

  async #payload(item: ResolvedDataset<P>, version: string): Promise<string> {
    const { id, name } = item.dataset;
    const key = `${id} ${version}`;
    const cached = this.#payloads.get(key);
    if (cached !== undefined) {
      // Moves to the end, so that the first one is always the one not used for longest.
      this.#payloads.delete(key);
      this.#payloads.set(key, cached);
      this.metrics.record('payload_cache_hits', 1, { dataset: name });
      return cached.data;
    }
    // Many clients ask for the same new version right after a notification. They all wait for
    // one call of the loader.
    let loading = this.#loading.get(key);
    if (!loading) {
      loading = this.#load(item, version, key).finally(() => this.#loading.delete(key));
      this.#loading.set(key, loading);
    }
    return loading;
  }

  async #load(item: ResolvedDataset<P>, version: string, key: string): Promise<string> {
    const data = await this.#runLoader(item);
    // Not if the dataset was withdrawn in the meantime.
    if (this.#payloadCacheSize > 0 && this.#isRegistered(item)) {
      this.#payloads.set(key, { item, version, data, checkedAt: performance.now() });
      for (const oldest of this.#payloads.keys()) {
        if (this.#payloads.size <= this.#payloadCacheSize) break;
        this.#payloads.delete(oldest);
      }
    }
    return data;
  }

  #isRegistered({ dataset }: ResolvedDataset<P>): boolean {
    return this.#datasets.get(dataset.name) === dataset;
  }

  #runLoader(item: ResolvedDataset<P>): Promise<string> {
    return this.#slots.run(() => this.#callLoader(item));
  }

  async #callLoader({ dataset, view }: ResolvedDataset<P>): Promise<string> {
    const { name } = dataset;
    const started = performance.now();
    let data: string;
    try {
      await this.store.settled?.();
      data = serialize(await dataset.load(copyOfView(view)));
    } catch (error) {
      this.metrics.record('load_failures', 1, { dataset: name });
      this.report(error, `loading "${name}" failed`);
      throw new SynclithError(`Loading "${name}" failed`, { cause: error });
    }
    this.metrics.record('loads', 1, { dataset: name });
    this.metrics.record('load_seconds', (performance.now() - started) / 1000, { dataset: name });
    return data;
  }

  // -- Audits --------------------------------------------------------------------------------------

  /**
   * Looks for data that has changed without a new version.
   *
   * Clients cannot notice such a change, and neither can this server, which keeps delivering what
   * it has in memory. The usual reason is something that writes to the tables without `bump()` or
   * a trigger.
   *
   * Everything this process keeps in memory under a current version is loaded once more and
   * compared. What it has not delivered yet, or no longer remembers, is not covered.
   *
   * ```ts
   * await sync.fetch(user, 'countries');
   * await runTheNightlyImport();
   * assert.deepEqual(await sync.audit(), []);
   * ```
   *
   * @param options.repair Creates a new version for whatever is found, so that clients replace
   *   their copies.
   * @returns the views whose data has changed. A dataset whose loader fails or returns something
   *   else each time is not among them, but reported, and counted in the metrics.
   * @throws {SynclithError} if two loaders do not return in time, or have not returned to an earlier
   *   audit yet, so that not everything could be looked at. What was found until then is reported,
   *   counted and repaired nevertheless.
   */
  async audit(options: { repair?: boolean } = {}): Promise<View[]> {
    const repair = options.repair ?? false;
    this.#checkAudits(repair);
    return this.#auditing.run(() => this.#audit([...this.#payloads.values()], repair, () => true));
  }

  /**
   * @internal Audits what nobody has looked at for `intervalMs`. Returns the time until there is
   * something to do again.
   *
   * Every payload has its own time. Processes that were started together therefore do not load the
   * same at the same moment, and an audit that ends early continues where it was.
   */
  async auditDue(intervalMs: number, repair: boolean, isWanted: () => boolean): Promise<number> {
    await this.#auditing.run(() => {
      const startedAt = performance.now();
      const isDue = ({ checkedAt }: Payload<P>) => checkedAt + intervalMs <= startedAt;
      return this.#audit([...this.#payloads.values()].filter(isDue), repair, isWanted);
    });
    const now = performance.now();
    // Whatever is loaded from here on is due after that.
    let oldest = now;
    for (const { checkedAt } of this.#payloads.values()) oldest = Math.min(oldest, checkedAt);
    return Math.max(0, oldest + intervalMs - now);
  }

  async #audit(
    payloads: readonly Payload<P>[],
    repair: boolean,
    isWanted: () => boolean,
  ): Promise<View[]> {
    if (payloads.length === 0) return [];
    if (this.#stuck.size >= MAX_STUCK_LOADERS) throw this.#incomplete();
    let incomplete: SynclithError | null = null;
    const snapshot = await this.#readForAudit(payloads);
    const suspects: { payload: Payload<P>; now: string }[] = [];
    // Those first that have waited longest. Whatever ends an audit early cannot do so before the
    // same ones each time.
    for (const payload of [...payloads].sort((a, b) => a.checkedAt - b.checkedAt)) {
      if (!isWanted()) break;
      if (this.#stuck.size >= MAX_STUCK_LOADERS) {
        incomplete = this.#incomplete();
        break;
      }
      payload.checkedAt = performance.now();
      if (!this.#isCurrent(payload, snapshot)) continue;
      const now = await this.#loadForAudit(payload.item);
      if (now === null) continue;
      this.metrics.record('audits', 1, { dataset: payload.item.dataset.name });
      if (now !== payload.data) suspects.push({ payload, now });
    }
    const { found, incomplete: unconfirmed } = await this.#confirm(suspects);
    if (repair && found.length > 0) {
      const keys = new Map<string, RevisionKey>();
      for (const { dataset, view } of found) {
        const key = { partition: partitionKey(view.partition), dataset: dataset.name };
        keys.set(JSON.stringify(key), key);
      }
      const repairing = this.store.bumpAlone!(inOrder([...keys.values()]));
      await within(READ_TIMEOUT_MS, repairing, 'The version store does not answer');
      this.nudge();
    }
    // An empty list would say that everything is in order.
    if (incomplete ?? unconfirmed) throw incomplete ?? unconfirmed;
    return found.map(({ view }) => copyOfView(view));
  }

  /** Loads what seems to have changed again, and reports what certainly has. */
  async #confirm(
    suspects: readonly { payload: Payload<P>; now: string }[],
  ): Promise<{ found: ResolvedDataset<P>[]; incomplete: SynclithError | null }> {
    const found: ResolvedDataset<P>[] = [];
    let incomplete: SynclithError | null = null;
    if (suspects.length === 0) return { found, incomplete };
    await new Promise((resolve) => setTimeout(resolve, AUDIT_PAUSE_MS));
    const seen: { payload: Payload<P>; now: string; again: string | null }[] = [];
    const alreadyStuck = new Set(this.#stuck.keys());
    const isOver = () =>
      this.#stuck.size >= MAX_STUCK_LOADERS &&
      [...this.#stuck.keys()].some((key) => !alreadyStuck.has(key));
    for (const { payload, now } of suspects) {
      if (isOver()) {
        incomplete = this.#incomplete();
        break;
      }
      seen.push({ payload, now, again: await this.#loadForAudit(payload.item) });
    }
    // Read last. A change that was reported is committed together with its version, so if a version
    // is still the same, none of the calls above can have seen one.
    const snapshot = await this.#readForAudit(suspects.map(({ payload }) => payload));
    const unclear = new Set<string>();
    for (const { payload, now, again } of seen) {
      if (again === null || !this.#isCurrent(payload, snapshot)) continue;
      const { dataset, view } = payload.item;
      const details = { dataset: dataset.name, partition: view.partition };
      if (await hasChanged(payload.data, now, again)) {
        found.push(payload.item);
        this.metrics.record('unreported_changes', 1, details);
      } else {
        unclear.add(dataset.name);
        this.metrics.record('audits_inconclusive', 1, details);
      }
    }

    for (const name of new Set(found.map(({ dataset }) => dataset.name))) {
      this.report(
        new SynclithError(
          'Something writes to its tables without bump() or a trigger, or the data depends on ' +
            'more than the tables',
        ),
        `"${name}" has changed, but its version has not, so clients keep outdated data`,
      );
    }
    for (const name of unclear) {
      this.report(
        new SynclithError(
          'Its loader returns the same data in another order, or something else each time',
        ),
        `"${name}" cannot be audited`,
      );
    }
    return { found, incomplete };
  }

  #incomplete(): SynclithError {
    const names = [...new Set(this.#stuck.values())].sort(byCodePoint).join(', ');
    return new SynclithError(
      `Not everything could be audited, because loaders have not returned: ${names}`,
    );
  }

  #readForAudit(payloads: readonly Payload<P>[]): Promise<Snapshot> {
    const reading = this.#readFor(payloads.map(({ item }) => item));
    return within(READ_TIMEOUT_MS, reading, 'The version store does not answer');
  }

  #isCurrent({ item, version }: Payload<P>, snapshot: Snapshot): boolean {
    return this.#isRegistered(item) && item.versionIn(snapshot) === version;
  }

  /** Calls the loader. A failure is counted and reported as always, and nothing else. */
  async #loadForAudit(item: ResolvedDataset<P>): Promise<string | null> {
    const { dataset, view, scopeDigest } = item;
    const key = JSON.stringify([dataset.id, view.partition, scopeDigest]);
    const fail = () => {
      this.metrics.record('load_failures', 1, { dataset: dataset.name });
      const error = new SynclithError(`Loading "${dataset.name}" takes too long`);
      this.report(error, `"${dataset.name}" could not be audited`);
      return null;
    };
    if (this.#stuck.has(key)) return fail();
    return this.#slots.run(async () => {
      const loading = this.#callLoader(item).catch(() => null);
      try {
        return await within(AUDIT_LOAD_TIMEOUT_MS, loading, 'The loader takes too long');
      } catch {
        // Others can use the slot from here on, even if the loader is still running.
        this.#stuck.set(key, dataset.name);
        void loading.then(() => this.#stuck.delete(key));
        return fail();
      }
    });
  }

  #checkAudits(repair: boolean): void {
    if (this.#payloadCacheSize <= 0) {
      throw new RangeError(
        'An audit compares with the payloads in memory, so "payloadCacheSize" must not be 0',
      );
    }
    if (repair && !this.store.bumpAlone) {
      throw new TypeError(
        'To repair something, the version store needs a method "bumpAlone()", see VersionStore',
      );
    }
  }

  // -- Critical operations -------------------------------------------------------------------------

  /**
   * Refuses to continue unless the client has decided on current reference data.
   *
   * Call it inside the transaction of the operation, before reading reference data. The versions
   * stay locked until that transaction ends, so nothing can change between this check and your
   * commit.
   *
   * @param claimed Versions the client has based its decision on. Straight from the request:
   *   anything that is not a matching version counts as outdated.
   * @throws {StaleReferenceError} with the current version of each outdated dataset
   */
  requireCurrent(
    principal: P,
    claimed: unknown,
    options: { datasets: readonly string[]; tx?: Tx },
  ): Awaitable<void> {
    const names = new Set(options.datasets);
    const resolved = this.resolve(principal);
    const partitions = new Set([ALL_PARTITIONS]);
    for (const name of names) {
      this.#dataset(name);
      const item = resolved.get(name);
      if (item) partitions.add(partitionKey(item.view.partition));
    }
    return andThen(this.store.readLocked(partitions, names, options.tx), (snapshot) => {
      const stale: [string, string | null][] = [];
      for (const name of names) {
        const current = resolved.get(name)?.versionIn(snapshot) ?? null;
        const theirs = isRecord(claimed) && Object.hasOwn(claimed, name) ? claimed[name] : null;
        if (current === null || theirs !== current) stale.push([name, current]);
      }
      if (stale.length === 0) return;
      this.metrics.record('stale_operations_rejected', 1, {
        datasets: stale.map(([name]) => name),
      });
      throw new StaleReferenceError(Object.fromEntries(stale));
    });
  }

  // -- Notifications -----------------------------------------------------------------------------------

  /**
   * Attaches a client to the stream of notifications. Use it to add Synclith to a WebSocket you
   * already have:
   *
   * ```ts
   * const connection = sync.connect(user, (message) => socket.send(JSON.stringify({ synclith: message })));
   * socket.on('close', () => connection.close());
   * ```
   *
   * @param options.reauthenticate Returns the current principal, or nothing once the credentials
   *   are no longer valid. The connection ends as `revoked` then, and you should close the socket.
   */
  connect(
    principal: P,
    send: Send,
    options: { reauthenticate?: Reauthenticate<P> } = {},
  ): Connection<P> {
    return this.#hub.connect(principal, send, options.reauthenticate);
  }

  /** Clients attached to this process. */
  get connections(): readonly Connection<P>[] {
    return [...this.#hub.connections];
  }

  /** Invalidates all versions. Call it after restoring the database from a backup. */
  async rotateEpoch(): Promise<string> {
    const epoch = await this.store.rotateEpoch();
    this.nudge();
    return epoch;
  }

  #dataset(name: string): Dataset<P> {
    const dataset = this.#datasets.get(name);
    if (!dataset) throw new Error(`Unknown dataset "${name}"`);
    return dataset;
  }
}

/** For somebody who may change it. The original is still needed. */
const copyOfView = (view: View): View => Object.freeze({ ...view, scope: copyOf(view.scope) });

/**
 * The order in which rows are locked. It has to be the same everywhere, or two transactions could
 * wait for each other.
 */
const inOrder = (keys: readonly RevisionKey[]): RevisionKey[] =>
  [...keys].sort(
    (a, b) => byCodePoint(a.partition, b.partition) || byCodePoint(a.dataset, b.dataset),
  );

/** Lets a limited number of tasks run at the same time, in the order they came. */
class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(count: number) {
    this.#free = count;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hands its place over directly. Nobody can slip in between.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free += 1;
    }
  }
}

/** Continues at once with a plain value, so that synchronous stores stay synchronous. */
function andThen<T, R>(value: Awaitable<T>, next: (value: T) => R): Awaitable<R> {
  return isThenable(value) ? (value as Promise<T>).then(next) : next(value as T);
}

const isThenable = (value: unknown): value is Promise<never> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Writes data as JSON, and refuses what JSON would silently turn into something else: `NaN`
 * would become `null`, a `Map` an empty object.
 */
function serialize(data: unknown): string {
  const text = JSON.stringify(data, (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError(`${value} cannot be written as JSON`);
    }
    if (value instanceof Map || value instanceof Set || isThenable(value)) {
      throw new TypeError(`A ${value.constructor.name} cannot be written as JSON`);
    }
    return value;
  }) as string | undefined;
  if (text === undefined) throw new TypeError(`The loader returned ${typeof data}, not data`);
  return text;
}

/** An `async` function would let everybody in, because a promise is never `false`. */
function decided(allowed: unknown, name: string): boolean {
  if (isThenable(allowed)) throw new TypeError(`access() of "${name}" must not be asynchronous`);
  return Boolean(allowed);
}

/**
 * An id as text. "undefined" or "NaN" would be a perfectly valid one, shared by everybody who has
 * none, so these are mistakes.
 */
function textOf(id: unknown, what: string, mayBeEmpty = false): string {
  const isValid =
    (typeof id === 'string' && (mayBeEmpty || id !== '')) ||
    (typeof id === 'number' && Number.isFinite(id)) ||
    typeof id === 'bigint';
  if (isValid) return String(id);
  throw new TypeError(`${what} has to be text or a number`);
}

function positive(name: string, value: number): number {
  if (value > 0) return value;
  throw new RangeError(`"${name}" has to be greater than 0`);
}

/** A hook that fails must not take anything else down with it. */
function guarded(hook: ErrorHook): ErrorHook {
  return (error, message) =>
    runHook(
      () => hook(error, message),
      (failure) => reportToConsole(failure, 'the error hook failed'),
    );
}
