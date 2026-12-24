import { readFileSync } from 'node:fs';
import type { Send, ServerMessage } from '../src/hub.js';
import type { SynclithServer, SynclithServerOptions } from '../src/core.js';
import { createSynclithServer } from '../src/core.js';

export interface User {
  id: string;
  org: string;
  role: string;
  grants?: ReadonlySet<string>;
}

export const user = (id: string, changes: Partial<User> = {}): User => ({
  id,
  org: 'acme',
  role: 'clerk',
  ...changes,
});
export const ALICE = user('alice', { role: 'manager' });
export const BOB = user('bob');
export const EVE = user('eve', { org: 'globex' });

export const quiet = () => undefined;
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- decided by the store
export function build<Tx = any, Own = Tx>(
  options: Partial<SynclithServerOptions<User, Tx, Own>> = {},
): SynclithServer<User, Tx, Own> {
  return createSynclithServer<User, Tx, Own>({
    identify: ({ org, id }) => `${org}:${id}`,
    secret: 'test',
    pollIntervalMs: 20,
    onError: quiet,
    ...options,
  });
}

/** The same three datasets as in the tests of the Python library. */
export function register(sync: SynclithServer<User>): SynclithServer<User> {
  return sync
    .dataset('countries', () => ['KZ', 'DE'])
    .dataset('departments', {
      partition: ({ org }) => org,
      load: ({ partition }) => [`${partition}-hq`],
    })
    .dataset('limits', {
      scope: ({ role }) => role,
      access: ({ role }) => role !== 'guest',
      load: ({ scope }) => ({ role: scope }),
    });
}

/** Collects what a connection sends. */
export class Inbox {
  readonly messages: ServerMessage[] = [];
  #wake: (() => void) | null = null;

  readonly send: Send = (message) => {
    this.messages.push(message);
    this.#wake?.();
  };

  async next<T extends ServerMessage['type']>(
    type: T,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + 3000;
    for (;;) {
      for (let message = this.messages.shift(); message; message = this.messages.shift()) {
        if (message.type === type) return message as Extract<ServerMessage, { type: T }>;
      }
      if (Date.now() > deadline) throw new Error(`No "${type}" has arrived`);
      await Promise.race([wait(100), new Promise<void>((resolve) => (this.#wake = resolve))]);
    }
  }

  /** Everything but keep-alives received within the given time. */
  async silence(ms = 150): Promise<ServerMessage[]> {
    await wait(ms);
    return this.messages.splice(0).filter(({ type }) => type !== 'ping');
  }
}

export const vectors = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../../protocol/${name}-vectors.json`, import.meta.url), 'utf8'),
  ) as T;
