import { isRecord } from './transport.js';

export type TabMessage =
  /** New data is in shared storage. */
  | { readonly type: 'stored'; readonly context: string; readonly names: readonly string[] }
  /** The server withdrew these datasets. */
  | { readonly type: 'removed'; readonly context: string; readonly names: readonly string[] }
  /** The user signed out or switched accounts. */
  | { readonly type: 'deactivated'; readonly context: string };

/**
 * Cooperation between tabs of the same browser.
 *
 * - A Web Lock lets one tab talk to the server at a time. The others wait, then find the
 *   result in shared storage instead of requesting it again.
 * - BroadcastChannel tells other tabs about new data right away.
 *
 * Both are optimizations. If either is missing, or a message gets lost, tabs merely send
 * redundant requests: every tab verifies versions on its own, and storage arbitrates writes.
 */
export class Tabs {
  readonly #channel: BroadcastChannel | null;
  readonly #lockName: string;
  readonly #lockTimeoutMs: number;
  readonly #enabled: boolean;

  constructor(
    namespace: string,
    enabled: boolean,
    lockTimeoutMs: number,
    onMessage: (message: TabMessage) => void,
  ) {
    this.#enabled = enabled;
    this.#lockName = `synclith:${namespace}`;
    this.#lockTimeoutMs = lockTimeoutMs;
    this.#channel =
      enabled && typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(`synclith:${namespace}`)
        : null;
    if (this.#channel) {
      this.#channel.onmessage = (event: MessageEvent<unknown>) => {
        if (isRecord(event.data) && typeof event.data['context'] === 'string') {
          onMessage(event.data as TabMessage);
        }
      };
      // Node.js keeps the process alive for open channels, browsers have no such method.
      (this.#channel as { unref?: () => void }).unref?.();
    }
  }

  send(message: TabMessage): void {
    try {
      this.#channel?.postMessage(message);
    } catch {
      // Messages are a courtesy to other tabs. A channel that cannot send, for example because
      // it is closed, must not stop what the caller does next, such as clearing the screen.
    }
  }

  /** Runs `task` while no other tab runs one for the same context. */
  async exclusive(context: string, signal: AbortSignal, task: () => Promise<void>): Promise<void> {
    const locks = this.#enabled ? globalThis.navigator?.locks : undefined;
    if (!locks) return task();
    let started = false;
    try {
      await locks.request(
        `${this.#lockName}:${context}`,
        // A tab that is stuck must not hold up the others forever.
        { signal: AbortSignal.any([signal, AbortSignal.timeout(this.#lockTimeoutMs)]) },
        () => {
          started = true;
          return task();
        },
      );
    } catch (error) {
      if (started || signal.aborted) throw error;
      return task();
    }
  }

  close(): void {
    this.#channel?.close();
  }
}
