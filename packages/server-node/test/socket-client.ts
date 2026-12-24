import { WebSocket } from 'ws';
import type { SynclithServer } from '../src/core.js';
import type { User } from './helpers.js';
import { ALICE, wait } from './helpers.js';

/** What a test has opened. The last one is closed first. */
export const open: (() => unknown)[] = [];
export async function closeAll(): Promise<void> {
  for (const close of open.splice(0).reverse()) await close();
}

/** A client that is not the library, to see exactly what goes over the wire. */
export class Client {
  readonly messages: Record<string, unknown>[] = [];
  readonly closed: Promise<number>;
  readonly socket: WebSocket;

  constructor(url: string, headers: Record<string, string> = { Cookie: 'user=alice' }) {
    this.socket = new WebSocket(url, { headers });
    this.socket.on('message', (data) =>
      this.messages.push(JSON.parse(String(data)) as Record<string, unknown>),
    );
    this.closed = new Promise((resolve, reject) => {
      this.socket.on('close', (code) => resolve(code));
      this.socket.on('error', reject);
    });
    this.closed.catch(() => undefined);
    open.push(() => this.socket.terminate());
  }

  async say(message: unknown): Promise<this> {
    if (this.socket.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => this.socket.once('open', resolve));
    }
    this.socket.send(
      typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message),
    );
    return this;
  }

  async next(type: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const index = this.messages.findIndex((message) => message['type'] === type);
      if (index >= 0) return this.messages.splice(0, index + 1)[index]!;
      if (Date.now() > deadline) throw new Error(`No "${type}" has arrived`);
      await wait(2);
    }
  }
}

export const hello = (sync: SynclithServer<User>, changes: object = {}) => ({
  type: 'hello',
  protocol: 1,
  context: sync.contextKey(ALICE),
  ...changes,
});
