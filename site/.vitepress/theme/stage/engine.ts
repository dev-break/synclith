import type { Channel, ChannelEvents, DatasetState, SyncResponse, Transport } from 'synclith';
import { MemoryStorage, SynclithError, createSynclith } from 'synclith';
import { reactive } from 'vue';

/**
 * Runs the real library on the page. Only the server is made up, and every message needs a
 * noticeable time for each direction so that visitors can follow it.
 */
export const LEG_MS = 640;

/** As many as fit side by side. */
export const MAX_STEPS = 4;

export const LISTS = ['rate', 'terms', 'discount'] as const;
export type ListName = (typeof LISTS)[number];
export type Place = 'server' | 'tab-0' | 'tab-1';

/** What the visitor can choose from. The first one is there at the beginning. */
export const VALUES: Record<ListName, readonly number[]> = {
  rate: [20, 22, 24],
  terms: [30, 45, 60],
  discount: [5, 10, 15],
};

export interface Parcel {
  readonly kind: 'notice' | 'question' | 'answer' | 'handover';
  readonly from: Place;
  readonly to: Place;
  /** `null`: the parcel concerns all lists. */
  readonly list: ListName | null;
  readonly version: number | null;
  /** Only messages that carry data have one. */
  readonly value: number | null;
}

export type StepKey =
  | 'changed'
  | 'announced'
  | 'unheard'
  | 'asked'
  | 'current'
  | 'sent'
  | 'sentAll'
  | 'handover'
  | 'cache'
  | 'cut'
  | 'restored';

/** One step of what follows from the last thing the visitor did. */
export interface Step {
  readonly id: number;
  /** A question turns into its answer. */
  key: StepKey;
  readonly tab: number | null;
  /** `null`: several. */
  list: ListName | null;
  value: number | null;
  version: number | null;
  /** How many values were passed on. */
  count: number;
}

export type TabState = 'loading' | 'sync' | 'updating' | 'checking' | 'offline';

interface ShownList {
  value: number | null;
  version: number | null;
  stale: boolean;
}

export interface StageState {
  online: boolean;
  /** Both count from the last thing the visitor did, like the steps. */
  requests: number;
  downloads: number;
  server: Record<ListName, { value: number; version: number }>;
  tabs: { state: TabState; lists: Record<ListName, ShownList> }[];
  steps: Step[];
}

const eachList = <T>(create: (name: ListName) => T) =>
  Object.fromEntries(LISTS.map((name) => [name, create(name)])) as Record<ListName, T>;

/** What is on screen before the engine starts, and what is rendered on the server. */
export function initialState(): StageState {
  const shown = () => ({
    state: 'sync' as TabState,
    lists: eachList((name) => ({ value: VALUES[name][0]!, version: 1, stale: false })),
  });
  return {
    online: true,
    requests: 0,
    downloads: 0,
    server: eachList((name) => ({ value: VALUES[name][0]!, version: 1 })),
    tabs: [shown(), shown()],
    steps: [],
  };
}

type Client = ReturnType<typeof createSynclith<Record<ListName, number>>>;

const revisionOf = (version: string | null) => (version ? Number(version.split('.').at(-1)) : null);

export class Stage {
  readonly state: StageState;
  readonly #send: (parcel: Parcel) => void;
  readonly #storage = new MemoryStorage();
  readonly #namespace = `stage-${Math.random().toString(36).slice(2)}`;
  readonly #clients: (Client | null)[] = [null, null];
  readonly #connections = new Map<number, ChannelEvents>();
  readonly #waiting = new Map<number, () => void>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #counted = 0;
  #underway = 0;

  constructor(state: StageState, send: (parcel: Parcel) => void) {
    this.state = reactive(state);
    this.#send = send;
  }

  start(): void {
    this.#open(0);
    this.#open(1);
  }

  destroy(): void {
    for (const client of this.#clients) client?.destroy();
    for (const timer of this.#timers) clearTimeout(timer);
  }

  /** Somebody changes a value on the server. */
  change(name: ListName, value: number): void {
    const row = this.state.server[name];
    if (row.value === value) return;
    row.value = value;
    row.version += 1;
    this.#begin();
    this.#step('changed', { list: name, value });
    this.#step(this.state.online ? 'announced' : 'unheard', { list: name, version: row.version });
    for (const [tab, connection] of this.#connections) {
      const version = this.#version(name);
      this.#send({
        kind: 'notice',
        from: 'server',
        to: place(tab),
        list: name,
        version: row.version,
        value: null,
      });
      this.#after(LEG_MS, () => {
        if (this.#connections.get(tab) === connection) {
          connection.message({ type: 'changed', versions: { [name]: version } });
        }
      });
    }
  }

  cut(): void {
    this.state.online = false;
    this.#begin();
    this.#step('cut');
    for (const [tab, connection] of [...this.#connections]) {
      this.#connections.delete(tab);
      connection.down(1000);
    }
  }

  restore(): void {
    this.state.online = true;
    this.#begin();
    this.#step('restored');
    const reconnects = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const reconnect of reconnects) reconnect();
  }

  reload(tab: number): void {
    this.#begin();
    this.#clients[tab]?.destroy();
    this.#clients[tab] = null;
    Object.assign(this.state.tabs[tab]!, blank());
    this.#after(420, () => this.#open(tab));
  }

  #open(tab: number): void {
    this.#clients[tab]?.destroy();
    Object.assign(this.state.tabs[tab]!, blank());
    const client: Client = createSynclith<Record<ListName, number>>({
      datasets: { rate: {}, terms: {}, discount: {} },
      namespace: this.#namespace,
      transport: this.#transport(tab),
      channel: this.#channel(tab),
      storage: this.#storage,
      notificationDelayMs: 90,
      confirmationTtlMs: 6000,
      // Routine checks would show up in the middle of what the visitor is looking at.
      fallbackIntervalMs: 0,
      revalidateIntervalMs: 0,
      revalidateOnVisibleAfterMs: Infinity,
    });
    this.#clients[tab] = client;
    const show = () => {
      if (this.#clients[tab] === client) this.#show(tab, client);
    };
    for (const name of LISTS) client.subscribe(name, show);
    client.onStatus(show);
    client.onEvent((event) => {
      if (event.type === 'hydrated' && event.hits.length > 0) this.#step('cache', { tab });
      if (event.type === 'updated' && event.source === 'tab') {
        const list = event.dataset as ListName;
        this.#send({
          kind: 'handover',
          from: place(1 - tab),
          to: place(tab),
          list,
          version: revisionOf(event.version),
          value: client.get(list).data ?? null,
        });
        this.#add(this.#find(tab, ['handover']) ?? this.#step('handover', { tab }), [list]);
      }
    });
    void client.activate('visitor');
  }

  #show(tab: number, client: Client): void {
    const target = this.state.tabs[tab]!;
    const states = LISTS.map((name) => client.get(name) as DatasetState<number>);
    states.forEach((state, index) => {
      Object.assign(target.lists[LISTS[index]!], {
        value: state.data ?? null,
        version: revisionOf(state.version),
        stale: state.freshness === 'stale',
      });
    });
    const { connection, confirmed } = client.status;
    if (states.some(({ data }) => data === undefined)) target.state = 'loading';
    else if (connection === 'waiting') target.state = 'offline';
    else if (states.some(({ freshness }) => freshness === 'stale')) target.state = 'updating';
    else target.state = confirmed ? 'sync' : 'checking';
  }

  #transport(tab: number): Transport {
    return async ({ known }, signal) => {
      this.#assertOnline();
      this.state.requests += 1;
      this.#underway += 1;
      try {
        return await this.#answer(tab, known, signal);
      } finally {
        this.#underway -= 1;
      }
    };
  }

  async #answer(
    tab: number,
    known: Readonly<Record<string, string | null>>,
    signal: AbortSignal,
  ): Promise<SyncResponse> {
    const names = Object.keys(known) as ListName[];
    const only = names.length === 1 ? names[0]! : null;
    const version = only && revisionOf(known[only] ?? null);
    this.#send({
      kind: 'question',
      from: place(tab),
      to: 'server',
      list: only,
      version,
      value: null,
    });
    this.#question(tab, version);
    await this.#travel(signal);

    const current = names.filter((name) => known[name] === this.#version(name));
    const changed = names.filter((name) => !current.includes(name));
    for (const list of changed) {
      const { version, value } = this.state.server[list];
      this.#send({ kind: 'answer', from: 'server', to: place(tab), list, version, value });
    }
    if (changed.length === 0) {
      this.#send({
        kind: 'answer',
        from: 'server',
        to: place(tab),
        list: null,
        version: null,
        value: null,
      });
    }
    this.state.downloads += changed.length;
    // The visitor may have started a new story while the question was on its way.
    const step = this.#question(tab, version);
    this.#add(step, changed);
    if (step.count === 0) step.key = 'current';
    else step.key = changed.length === LISTS.length ? 'sentAll' : 'sent';
    const answer = {
      current,
      changed: Object.fromEntries(
        changed.map((name) => [
          name,
          { version: this.#version(name), data: this.state.server[name].value },
        ]),
      ),
      ahead: [],
      unavailable: [],
      failed: [],
    };
    await this.#travel(signal);
    return answer;
  }

  #channel(tab: number): Channel {
    return (events) => {
      let closed = false;
      const connect = () => {
        if (closed) return;
        if (!this.state.online) {
          this.#waiting.set(tab, connect);
          events.down(1000);
          return;
        }
        events.connecting();
        this.#after(LEG_MS, () => {
          if (closed) return;
          if (!this.state.online) return connect();
          this.#connections.set(tab, connection);
          const versions = Object.fromEntries(LISTS.map((name) => [name, this.#version(name)]));
          events.message({ type: 'ready', versions });
        });
      };
      // Losing the connection has to lead back here.
      const connection: ChannelEvents = {
        ...events,
        down: (retryInMs) => {
          this.#waiting.set(tab, connect);
          events.down(retryInMs);
        },
      };
      connect();
      return {
        wake() {},
        close: () => {
          closed = true;
          if (this.#connections.get(tab) === connection) this.#connections.delete(tab);
          if (this.#waiting.get(tab) === connect) this.#waiting.delete(tab);
        },
      };
    };
  }

  #version(name: ListName): string {
    return `stage.1.0.${this.state.server[name].version}`;
  }

  #assertOnline(): void {
    if (!this.state.online) throw new SynclithError('network', 'The connection is cut');
  }

  async #travel(signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => this.#after(LEG_MS, resolve));
    if (signal.aborted) throw new SynclithError('network', 'Aborted');
    this.#assertOnline();
  }

  #after(delay: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      run();
    }, delay);
    this.#timers.add(timer);
  }

  /** The visitor did something, so a new story begins. */
  #begin(): void {
    this.state.steps.length = 0;
    this.state.requests = this.#underway;
    this.state.downloads = 0;
  }

  #find(tab: number, keys: readonly StepKey[]): Step | undefined {
    return this.state.steps.find((step) => step.tab === tab && keys.includes(step.key));
  }

  /** One step per tab, no matter how often it asks. */
  #question(tab: number, version: number | null): Step {
    return (
      this.#find(tab, ['asked', 'current', 'sent', 'sentAll']) ??
      this.#step('asked', { tab, version })
    );
  }

  #add(step: Step, lists: readonly ListName[]): void {
    const isFirst = step.count === 0;
    step.count += lists.length;
    step.list = isFirst && lists.length === 1 ? lists[0]! : null;
    step.value = step.list && this.state.server[step.list].value;
  }

  #step(key: StepKey, details: Partial<Omit<Step, 'id' | 'key'>> = {}): Step {
    this.#counted += 1;
    this.state.steps.push({
      id: this.#counted,
      key,
      tab: null,
      list: null,
      value: null,
      version: null,
      count: 0,
      ...details,
    });
    // Somebody who clicks faster than the messages travel sees the latest ones.
    if (this.state.steps.length > MAX_STEPS) this.state.steps.shift();
    return this.state.steps.at(-1)!;
  }
}

const place = (tab: number): Place => `tab-${tab as 0 | 1}`;

const blank = () => ({
  state: 'loading' as TabState,
  lists: eachList(() => ({ value: null, version: null, stale: false })),
});
