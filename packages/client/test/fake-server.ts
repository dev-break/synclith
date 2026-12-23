import type { Channel, ChannelEvents, ServerMessage } from '../src/channel.js';
import { SynclithError } from '../src/errors.js';
import type { SyncRequest, SyncResponse, Transport } from '../src/transport.js';
import { compareVersions } from '../src/version.js';

interface Row {
  revision: number;
  data: unknown;
  scope: string;
  schema: number;
}

/**
 * Follows the protocol in memory. Requests can be held back to create every order of events
 * a real network might produce.
 */
export class FakeServer {
  epoch = 'e1';
  readonly rows = new Map<string, Row>();
  readonly requests: SyncRequest[] = [];
  readonly connections = new Set<ChannelEvents>();
  readonly failing = new Set<string>();
  /** Who the browser is signed in as. `null` accepts every context. */
  signedInAs: string | null = null;
  error: SynclithError | null = null;
  acceptConnections = true;
  notify = true;
  #gate: Promise<void> | null = null;

  constructor(data: Record<string, unknown>) {
    for (const [name, value] of Object.entries(data)) {
      this.rows.set(name, { revision: 1, data: value, scope: '0', schema: 1 });
    }
  }

  version(name: string): string {
    const { schema, scope, revision } = this.rows.get(name)!;
    return `${this.epoch}.${schema}.${scope}.${revision}`;
  }

  versions(): Record<string, string> {
    return Object.fromEntries([...this.rows.keys()].map((name) => [name, this.version(name)]));
  }

  set(name: string, data: unknown): string {
    const row = this.rows.get(name)!;
    row.revision += 1;
    row.data = data;
    if (this.notify) this.send({ type: 'changed', versions: { [name]: this.version(name) } });
    return this.version(name);
  }

  send(message: ServerMessage): void {
    for (const connection of [...this.connections]) connection.message(message);
  }

  dropConnections(): void {
    for (const connection of [...this.connections]) connection.down(20);
    this.connections.clear();
  }

  /** Holds the answers of requests from now on. Their content is decided on arrival. */
  hold(): () => void {
    let release!: () => void;
    this.#gate = new Promise((resolve) => (release = resolve));
    return () => {
      this.#gate = null;
      release();
    };
  }

  answer({ context, known }: SyncRequest): SyncResponse {
    if (this.error) throw this.error;
    if (this.signedInAs !== null && this.signedInAs !== context) {
      throw new SynclithError('context_mismatch', 'Another user is signed in');
    }
    const response = {
      current: [] as string[],
      changed: {} as Record<string, { version: string; data: unknown }>,
      ahead: [] as string[],
      unavailable: [] as string[],
      failed: [] as string[],
    };
    for (const [name, theirs] of Object.entries(known)) {
      const row = this.rows.get(name);
      if (!row) {
        response.unavailable.push(name);
        continue;
      }
      const version = this.version(name);
      const relation = theirs === null ? 'incomparable' : compareVersions(theirs, version);
      if (relation === 'same') response.current.push(name);
      else if (relation === 'newer') response.ahead.push(name);
      else if (this.failing.has(name)) response.failed.push(name);
      else response.changed[name] = { version, data: structuredClone(row.data) };
    }
    return response;
  }

  readonly transport: Transport = async (request, signal) => {
    this.requests.push(request);
    // The server decides when the request arrives. The answer may be delivered much later.
    let result: SyncResponse | SynclithError;
    try {
      result = this.answer(request);
    } catch (error) {
      result = error as SynclithError;
    }
    const gate = this.#gate;
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new SynclithError('network', 'aborted'));
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort);
      void (gate ?? Promise.resolve()).then(resolve);
    });
    if (result instanceof SynclithError) throw result;
    return result;
  };

  readonly channel: Channel = (events) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      events.connecting();
      timer = setTimeout(() => {
        if (!this.acceptConnections) {
          events.down(20);
          timer = setTimeout(connect, 20);
          return;
        }
        this.connections.add(events);
        events.message({ type: 'ready', versions: this.versions() });
      }, 1);
    };
    connect();
    const poll = setInterval(() => {
      if (!this.connections.has(events) && this.acceptConnections) {
        clearTimeout(timer);
        connect();
      }
    }, 30);
    return {
      wake() {},
      close: () => {
        clearTimeout(timer);
        clearInterval(poll);
        this.connections.delete(events);
      },
    };
  };
}

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(condition: () => boolean, message = 'condition'): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await wait(2);
  }
}
