import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';

const root = resolve(import.meta.dirname, '../..');
const local = join(root, '.venv/bin/python');
const python = process.env['SYNCLITH_PYTHON'] ?? (existsSync(local) ? local : 'python3');

const node = ({ url, port }: { url: string; port: number }) => ({
  command: process.execPath,
  args: ['--disable-warning=ExperimentalWarning', join(root, 'conformance/servers/node/app.ts')],
  env: { DATABASE_URL: url, PORT: String(port) },
});

/** Every implementation of a server. Another one takes one more line, and `servers/<name>`. */
export const SERVERS = {
  Python: ({ url, port }: { url: string; port: number }) => ({
    command: python,
    args: [
      ...['-m', 'uvicorn', '--app-dir', join(root, 'conformance/servers/python'), 'app:app'],
      ...['--port', String(port), '--log-level', 'warning'],
    ],
    env: { DATABASE_URL: url.replace('postgresql:', 'postgresql+psycopg:') },
  }),
  'Node.js': node,
  /** The same application, with other adapters for HTTP and WebSockets. */
  'Node.js with Fastify': (place: { url: string; port: number }) => {
    const { env, ...rest } = node(place);
    return { ...rest, env: { ...env, FRAMEWORK: 'fastify' } };
  },
};
export type ServerName = keyof typeof SERVERS;

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(
  condition: () => unknown,
  what: string | (() => string) = 'condition',
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${typeof what === 'string' ? what : what()}`);
    }
    await wait(5);
  }
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** A database for one suite. Several servers can use it at the same time. */
export async function createDatabase(
  kind: 'sqlite' | 'postgres' = 'sqlite',
): Promise<{ url: string; drop(): Promise<void> }> {
  if (kind === 'sqlite') {
    const directory = mkdtempSync(join(tmpdir(), 'synclith-'));
    return {
      url: `sqlite:///${join(directory, 'app.db')}`,
      drop: async () => rmSync(directory, { recursive: true, force: true }),
    };
  }
  const address = process.env['SYNCLITH_TEST_POSTGRES_URL']!.replace('+psycopg', '');
  const admin = new pg.Client(address);
  const schema = `conf_${randomBytes(6).toString('hex')}`;
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  return {
    url: `${address}?options=-csearch_path%3D${schema}`,
    drop: async () => {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/** A running reference application. */
export class TestServer {
  readonly name: ServerName;
  readonly port: number;
  readonly #database: string;
  readonly #env: Record<string, string>;
  #process: ChildProcess | null = null;

  constructor(name: ServerName, database: string, port: number, env: Record<string, string> = {}) {
    this.name = name;
    this.port = port;
    this.#database = database;
    this.#env = env;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get baseUrl(): string {
    return `${this.origin}/ref`;
  }

  get isRunning(): boolean {
    return this.#process !== null;
  }

  async start(): Promise<this> {
    const { command, args, env } = SERVERS[this.name]({ url: this.#database, port: this.port });
    let output = '';
    const child = spawn(command, args, {
      env: { ...process.env, ...env, ...this.#env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (data) => (output += String(data)));
    child.stderr.on('data', (data) => (output += String(data)));
    this.#process = child;
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`${this.name} has ended:\n${output}`);
      await wait(20);
      return fetch(`${this.origin}/stats`).then(
        ({ ok }) => ok,
        () => false,
      );
    }, `${this.name} to start`);
    return this;
  }

  /** Without a warning, as a crash would. */
  async kill(): Promise<void> {
    const child = this.#process;
    this.#process = null;
    if (!child || child.exitCode !== null) return;
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await ended;
  }

  /** One of the actions in README.md. */
  async control(action: string, body: object = {}): Promise<void> {
    const response = await fetch(`${this.origin}/control/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (response.status !== 204) throw new Error(`${action} failed: ${response.status}`);
  }

  change(dataset: string, value: unknown, options: { org?: string; commit?: boolean } = {}) {
    return this.control('change', { dataset, value, ...options });
  }

  async stats(): Promise<Record<string, number>> {
    return (await (await fetch(`${this.origin}/stats`)).json()) as Record<string, number>;
  }

  request(path: string, user: string | null = 'alice', init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (user !== null) headers.set('Authorization', `Bearer ${user}`);
    return fetch(`${this.origin}${path}`, { ...init, headers });
  }

  async manifest(user = 'alice'): Promise<{ context: string; versions: Record<string, string> }> {
    return (await (await this.request('/ref/manifest', user)).json()) as never;
  }
}
