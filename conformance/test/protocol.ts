import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect } from 'vitest';
import { WebSocket } from 'ws';
import type { TestServer } from './servers.js';
import { until } from './servers.js';

const schema = JSON.parse(
  readFileSync(new URL('../../protocol/protocol.schema.json', import.meta.url), 'utf8'),
) as { $id: string };
const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
ajv.addSchema(schema);

type Message =
  | 'syncRequest'
  | 'syncResponse'
  | 'manifest'
  | 'hello'
  | 'serverMessage'
  | 'error'
  | 'staleReference';

export function problemsOf(message: Message, value: unknown): string | null {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${message}`)!;
  return validate(value) ? null : ajv.errorsText(validate.errors);
}

/** Fails unless the value is what `protocol/protocol.schema.json` says. */
export function conforming<T>(message: Message, value: unknown): T {
  expect(problemsOf(message, value), JSON.stringify(value)).toBeNull();
  return value as T;
}

export interface SyncResponse {
  protocol: number;
  current: string[];
  changed: Record<string, { version: string; data?: unknown }>;
  ahead: string[];
  unavailable: string[];
  failed: string[];
}

export type Known = Record<string, string | null>;

/** Asks as a client would, and checks the shape of the answer. */
export async function sync(
  server: TestServer,
  user: string,
  known: Known,
  extra: object = {},
): Promise<SyncResponse> {
  const { context } = await server.manifest(user);
  const response = await server.request('/ref/sync', user, {
    method: 'POST',
    body: JSON.stringify({ protocol: 1, context, known, ...extra }),
  });
  expect(response.status).toBe(200);
  const answer = conforming<SyncResponse>('syncResponse', await response.json());
  const { current, changed, ahead, unavailable, failed } = answer;
  const mentioned = [...current, ...Object.keys(changed), ...ahead, ...unavailable, ...failed];
  expect(mentioned.sort(), 'every dataset is in exactly one group').toEqual(
    Object.keys(known).sort(),
  );
  return answer;
}

export const revisionOf = (stamp: string) => Number(stamp.split('.')[3]);
export const scopeOf = (stamp: string) => stamp.split('.')[2]!;

/** What docs/protocol.md says about digests, written down once more. */
export const digest = (json: string) =>
  createHmac('sha256', 'conformance').update(json).digest('hex');

/** The WebSocket seen from the outside. Every message is checked against the schema. */
export class Listener {
  readonly messages: { type: string; versions?: Record<string, string>; heartbeat?: number }[] = [];
  closeCode: number | null = null;
  readonly socket: WebSocket;

  constructor(server: TestServer, headers: Record<string, string> = {}) {
    this.socket = new WebSocket(`${server.baseUrl.replace('http', 'ws')}/events`, { headers });
    this.socket.on('message', (data) =>
      this.messages.push(conforming('serverMessage', JSON.parse(String(data)))),
    );
    this.socket.on('close', (code) => (this.closeCode = code));
    this.socket.on('error', () => undefined);
  }

  /** Connects and says hello for a user. */
  static async open(server: TestServer, user = 'alice'): Promise<Listener> {
    const listener = new Listener(server);
    const { context } = await server.manifest(user);
    await listener.say(
      conforming('hello', { type: 'hello', protocol: 1, context, token: user }) as object,
    );
    return listener;
  }

  async say(message: object | string): Promise<void> {
    if (this.socket.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => this.socket.once('open', resolve));
    }
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** The next message of a kind. What came before it is forgotten. */
  async next(type: string): Promise<(typeof this.messages)[number]> {
    let index = -1;
    await until(() => {
      index = this.messages.findIndex((message) => message.type === type);
      return index >= 0;
    }, `"${type}"`);
    return this.messages.splice(0, index + 1)[index]!;
  }

  /** Waits until `dataset` is announced with `version`. Other messages may come first. */
  async hears(dataset: string, version: string): Promise<void> {
    await until(
      () => this.messages.some(({ versions }) => versions?.[dataset] === version),
      `${dataset} at ${version}`,
    );
  }

  async closed(): Promise<number> {
    await until(() => this.closeCode !== null, 'the end of the connection');
    return this.closeCode!;
  }

  close(): void {
    this.socket.terminate();
  }
}
