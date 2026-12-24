/*
 * The reference application in Node.js. README.md in this folder's parent describes it.
 *
 *   DATABASE_URL=sqlite:///test.db PORT=8000 node conformance/servers/node/app.ts
 *
 * With FRAMEWORK=fastify, the plugin for Fastify answers instead of the handler for `node:http`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import websocket from '@fastify/websocket';
import type { Awaitable, VersionStore } from '@synclith/server';
import { createSynclithServer, StaleReferenceError } from '@synclith/server';
import { createFastifyPlugin } from '@synclith/server/fastify';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { attachWebSocket } from '@synclith/server/ws';
import fastify from 'fastify';
import pg from 'pg';

interface User {
  name: string;
  org: string;
  role: string;
  grants: ReadonlySet<string>;
}
type Row = Record<string, unknown>;
type Run = (sql: string, values?: unknown[]) => Awaitable<Row[]>;
type Body = Record<string, unknown>;

const FACTS: [dataset: string, org: string, value: unknown][] = [
  ['countries', '', ['KZ', 'DE']],
  ['departments', 'acme', ['Finance']],
  ['departments', 'globex', ['Research']],
  ['limits', '', 100],
  ['payroll', '', ['secret salary']],
  ['labels', '', 'Затраты'],
  ['currencies', '', ['KZT']],
];
const USERS: Record<string, { org: string; role: string; grants: string[] }> = {
  alice: { org: 'acme', role: 'manager', grants: ['write', 'read'] },
  bob: { org: 'acme', role: 'clerk', grants: ['read'] },
  eve: { org: 'globex', role: 'clerk', grants: ['read', 'write'] },
};

/** With signals, polls are so rare that only a signal can bring the news. */
const hasSignals = process.env['SIGNALS'] === '1';

// -- Database -----------------------------------------------------------------------------------

/** The application speaks one kind of SQL, and leaves the differences to this. */
function openDatabase(url: string): {
  run: Run;
  runIn: (tx: never) => Run;
  store: VersionStore & { createTables(): Awaitable<void> };
} {
  if (url.startsWith('sqlite:///')) {
    const db = new DatabaseSync(url.slice('sqlite:///'.length));
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
    const run: Run = (sql, values = []) =>
      db.prepare(sql.replace(/\$(\d)/g, '?$1')).all(...(values as string[])) as Row[];
    return { run, runIn: () => run, store: new SqliteVersionStore(db) };
  }
  const pool = new pg.Pool({ connectionString: url });
  const runOn =
    (client: pg.Pool | pg.PoolClient): Run =>
    async (sql, values) =>
      (await client.query(sql, values)).rows as Row[];
  return {
    run: runOn(pool),
    runIn: runOn,
    store: new PostgresVersionStore(pool, { notify: hasSignals }),
  };
}

const { run, runIn, store } = openDatabase(process.env['DATABASE_URL']!);

/** One after the other. Without waiting if the database does not make anybody wait. */
const inOrder = (steps: (() => Awaitable<unknown>)[]): Awaitable<unknown> =>
  steps.reduce<Awaitable<unknown>>(
    (done, step) => (done instanceof Promise ? done.then(step) : step()),
    undefined,
  );

// -- Synclith -----------------------------------------------------------------------------------

const sync = createSynclithServer({
  store,
  identify: (user: User) => `${user.org}:${user.name}`,
  secret: 'conformance',
  pollIntervalMs: hasSignals ? 60_000 : 50,
  heartbeatIntervalMs: 250,
  onError: () => undefined,
});

/** Loaders that keep what they have read until they are released. */
const held = new Map<string, { released: Promise<void>; release: () => void }>();
let waiting = 0;

async function fact(dataset: string, org = ''): Promise<unknown> {
  const value = await readFact(dataset, org);
  if (held.has(dataset)) {
    waiting += 1;
    await held.get(dataset)!.released;
    waiting -= 1;
  }
  return value;
}

async function readFact(dataset: string, org: string): Promise<unknown> {
  if ((await run('SELECT 1 FROM failures WHERE dataset = $1', [dataset])).length > 0) {
    throw new Error(`${dataset} is broken, and the password is hunter2`);
  }
  const [row] = await run('SELECT value FROM facts WHERE dataset = $1 AND org = $2', [
    dataset,
    org,
  ]);
  return JSON.parse(row!['value'] as string) as unknown;
}

sync
  .dataset('countries', () => fact('countries'))
  .dataset('departments', {
    partition: ({ org }) => org,
    load: ({ partition }) => fact('departments', partition!),
  })
  .dataset('limits', {
    scope: ({ role }) => role,
    access: ({ role }) => role !== 'guest',
    load: async ({ scope }) => ({ role: scope, limit: await fact('limits') }),
  })
  .dataset('payroll', {
    schema: 3,
    access: ({ role }) => role === 'manager',
    load: () => fact('payroll'),
  })
  .dataset('labels', {
    partition: ({ org }) => org,
    scope: ({ grants }) => ({ язык: 'қазақша', права: grants, n: [1, null, true] }),
    load: async ({ scope }) => ({
      text: await fact('labels'),
      grants: [...(scope as { права: Set<string> }).права].sort(),
    }),
  });

// -- Users ---------------------------------------------------------------------------------------

async function findUser(name: string | undefined): Promise<User | null> {
  if (name === 'banned') throw Object.assign(new Error('Forbidden'), { status: 403 });
  const sql = 'SELECT org, role, grants FROM users WHERE name = $1 AND active = 1';
  const [row] = (await run(sql, [name ?? ''])) as { org: string; role: string; grants: string }[];
  return row ? { name: name!, ...row, grants: new Set(JSON.parse(row.grants) as string[]) } : null;
}

const cookieOf = ({ headers }: IncomingMessage) =>
  /(?:^|; )user=([^;]*)/.exec(headers.cookie ?? '')?.[1];
const fromRequest = (request: IncomingMessage) =>
  findUser(request.headers.authorization?.replace(/^Bearer /, '') ?? cookieOf(request));

// -- What the tests can do -------------------------------------------------------------------------

const put = (on: Run, dataset: string, org: string, value: unknown) =>
  on(
    `INSERT INTO facts VALUES ($1, $2, $3)
ON CONFLICT (dataset, org) DO UPDATE SET value = excluded.value`,
    [dataset, org, JSON.stringify(value)],
  );
const putUser = (on: Run, name: string, changes: Partial<(typeof USERS)[string]> = {}) => {
  const { org, role, grants } = { ...USERS[name]!, ...changes };
  return on(
    `INSERT INTO users VALUES ($1, $2, $3, $4, 1) ON CONFLICT (name) DO UPDATE
SET role = excluded.role, grants = excluded.grants, active = 1`,
    [name, org, role, JSON.stringify(grants)],
  );
};
const seed = (on: Run) => [
  () => on('DELETE FROM failures'),
  ...FACTS.map(
    ([dataset, org, value]) =>
      () =>
        put(on, dataset, org, value),
  ),
  ...Object.keys(USERS).map((name) => () => putUser(on, name)),
];

class Rollback extends Error {}

const ACTIONS: Record<string, (body: Body) => Awaitable<unknown>> = {
  reset: () =>
    sync.transaction((tx) =>
      inOrder([
        ...seed(runIn(tx as never)),
        () => sync.bump(sync.datasets, { tx }),
        ...Object.entries(USERS).map(
          ([name, { org }]) =>
            () =>
              sync.accessChanged(`${org}:${name}`, { tx }),
        ),
      ]),
    ),
  change: async ({ dataset, org, value, commit = true }) => {
    const partition = (org as string | null | undefined) ?? undefined;
    try {
      await sync.transaction((tx) =>
        inOrder([
          () => put(runIn(tx as never), dataset as string, partition ?? '', value),
          () => sync.bump(dataset as string, { tx, ...(partition ? { partition } : {}) }),
          () => {
            if (!commit) throw new Rollback();
          },
        ]),
      );
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      sync.nudge();
    }
  },
  user: ({ name, active = true, ...changes }) =>
    sync.transaction((tx) =>
      inOrder([
        () => putUser(runIn(tx as never), name as string, changes),
        () =>
          active
            ? undefined
            : runIn(tx as never)('UPDATE users SET active = 0 WHERE name = $1', [name]),
        () => sync.accessChanged(`${USERS[name as string]!.org}:${name as string}`, { tx }),
      ]),
    ),
  fail: ({ dataset, failing }) =>
    run(
      failing
        ? 'INSERT INTO failures VALUES ($1) ON CONFLICT DO NOTHING'
        : 'DELETE FROM failures WHERE dataset = $1',
      [dataset],
    ),
  hold: ({ dataset, held: isHeld }) => {
    if (!isHeld) {
      held.get(dataset as string)!.release();
      held.delete(dataset as string);
      return;
    }
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    held.set(dataset as string, { released, release });
  },
  touch: ({ datasets }) => sync.transaction((tx) => sync.bump(datasets as string[], { tx })),
  rotate: () => sync.rotateEpoch(),
  currencies: ({ offered }) => {
    const isOffered = sync.datasets.includes('currencies');
    if (offered && !isOffered) sync.dataset('currencies', () => fact('currencies'));
    else if (!offered && isOffered) sync.unregister('currencies');
  },
};

// -- Server ------------------------------------------------------------------------------------------

async function bodyOf(request: IncomingMessage): Promise<Body> {
  let text = '';
  for await (const chunk of request.setEncoding('utf8')) text += chunk;
  return JSON.parse(text) as Body;
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const answer = (status: number, body?: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const name = /^\/control\/(\w+)$/.exec(request.url!)?.[1] ?? '';
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
  if (request.url === '/stats') {
    const connections = sync.connections.length;
    return answer(200, { ...sync.metrics.snapshot(), connections, waiting });
  }
  if (action) {
    await action(await bodyOf(request));
    return answer(204);
  }
  if (request.url !== '/orders') return answer(404);
  const user = (await fromRequest(request))!;
  const { versions, datasets } = await bodyOf(request);
  try {
    await sync.transaction((tx) =>
      sync.requireCurrent(user, versions, { datasets: datasets as string[], tx }),
    );
    answer(200, { ok: true });
  } catch (error) {
    if (!(error instanceof StaleReferenceError)) throw error;
    answer(error.status, error.toJSON());
  }
}

await store.createTables();
for (const statement of [
  `CREATE TABLE IF NOT EXISTS facts (dataset TEXT, org TEXT, value TEXT NOT NULL,
PRIMARY KEY (dataset, org))`,
  `CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, org TEXT, role TEXT,
grants TEXT, active INTEGER)`,
  'CREATE TABLE IF NOT EXISTS failures (dataset TEXT PRIMARY KEY)',
]) {
  await run(statement);
}
if (Number((await run('SELECT count(*) AS n FROM facts'))[0]!['n']) === 0) await inOrder(seed(run));

const port = Number(process.env['PORT']);
const allowed = JSON.parse(process.env['ALLOWED_ORIGINS'] ?? 'null') as string[] | null;
const sockets = { helloTimeoutMs: 500, ...(allowed ? { allowedOrigins: allowed } : {}) };

function handleOther(request: IncomingMessage, response: ServerResponse): void {
  handle(request, response).catch((failure: unknown) => {
    console.error(failure);
    response.writeHead(500).end();
  });
}

if (process.env['FRAMEWORK'] === 'fastify') {
  const app = fastify();
  await app.register(websocket);
  const plugin = createFastifyPlugin(sync, {
    authenticate: ({ raw }, token) => (token ? findUser(token) : fromRequest(raw)),
    ...sockets,
  });
  await app.register(plugin, { prefix: '/ref' });
  await app.register(async (other) => {
    other.removeAllContentTypeParsers();
    other.addContentTypeParser('*', (_request, _payload, done) => done(null));
    other.all('/*', (request, reply) => {
      reply.hijack();
      handleOther(request.raw, reply.raw);
    });
  });
  await app.listen({ port, host: '127.0.0.1' });
} else {
  const endpoints = createNodeHandler(sync, { basePath: '/ref', authenticate: fromRequest });
  const server = createServer((request, response) =>
    endpoints(request, response, () => handleOther(request, response)),
  );
  attachWebSocket(server, sync, {
    basePath: '/ref',
    authenticate: (request, token) => findUser(token || cookieOf(request)),
    ...sockets,
  });
  server.listen(port, '127.0.0.1');
}
