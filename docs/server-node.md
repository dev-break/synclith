# Server guide for Node.js

`@synclith/server` does for Node.js what the [Python library](server.md) does for Python. Both speak the same
[protocol](protocol.md), have the same features, and can even share a database. This page explains how to use it in
TypeScript or JavaScript. For the ideas behind it, read [Consistency](consistency.md) and [Security](security.md).

- [Quick start](#quick-start)
- [Datasets](#datasets)
- [Version stores](#version-stores)
- [Detecting changes](#detecting-changes)
- [Permissions](#permissions)
- [Critical operations](#critical-operations)
- [Frameworks](#frameworks)
- [WebSockets](#websockets)
- [Using a WebSocket you already have](#using-a-websocket-you-already-have)
- [Together with Python](#together-with-python)
- [Several server processes](#several-server-processes)
- [Monitoring](#monitoring)
- [Options](#options)

## Quick start

```bash
npm install @synclith/server ws pg
```

```ts
import { createSynclithServer } from '@synclith/server';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { attachWebSocket } from '@synclith/server/ws';
import express from 'express';
import type { IncomingMessage } from 'node:http';
import pg from 'pg';

interface User {
  id: number;
  orgId: number;
}
declare function userFromCookie(cookie: string | undefined): Promise<User | null>;

const pool = new pg.Pool({ query_timeout: 10_000 });
pool.on('error', (error) => console.error(error)); // a lost connection would end the process
const store = new PostgresVersionStore(pool);
await store.createTables();

const sync = createSynclithServer({
  store,
  identify: (user: User) => `${user.orgId}:${user.id}`,
  secret: process.env['SYNCLITH_SECRET']!,
});

sync.dataset('countries', async () => {
  const { rows } = await pool.query('SELECT code, name FROM countries ORDER BY name');
  return rows;
});

const authenticate = (request: IncomingMessage) => userFromCookie(request.headers.cookie);

const app = express();
app.use('/api/synclith', createNodeHandler(sync, { authenticate }));

const server = app.listen(8000);
attachWebSocket(server, sync, { basePath: '/api/synclith', authenticate });
```

Return `sync.contextKey(user)` wherever your application describes the signed-in user. The client passes it to
`activate()`.

Node.js 20.19 or later is required. The package has no dependencies. `ws` is needed for WebSockets, `pg` for PostgreSQL.

## Datasets

```ts
sync.dataset('price-lists', {
  schema: 2, // structure of the data
  partition: (user) => user.orgId, // versioned separately per organization
  scope: (user) => user.role, // content depends on the role
  access: (user) => user.canSeePrices, // otherwise the dataset does not exist
  load: ({ partition, scope }) => loadPriceLists(Number(partition), scope),
});
```

A loader returns anything that can be written as JSON, or a promise of it. `NaN`, `Map` and other values that JSON would
silently change are refused. A function alone is enough if the data is the same for everyone.

**What belongs where?**

| The data                                      | Use                                             |
| --------------------------------------------- | ----------------------------------------------- |
| is the same for everyone                      | nothing                                         |
| belongs to a tenant                           | `partition`. A change affects only that tenant. |
| differs by role, language, set of permissions | `scope`. Any JSON value, or a `Set`.            |
| differs for every user                        | `scope: (user) => user.id`, or do not cache it  |
| must not be seen by some users                | `access`                                        |

Loaders receive the partition and the scope, and never the user. [Why](security.md#loaders-cannot-leak-between-users)
`partition`, `scope` and `access` must not be asynchronous. Load what they need in `authenticate`.

## Version stores

**`PostgresVersionStore`** keeps revisions in two small tables next to your data. Create them with
`await store.createTables()`, which leaves existing ones alone, or put the statements from `postgresTables()` into a migration.

**`SqliteVersionStore`** does the same for `node:sqlite` and `better-sqlite3`:

```ts
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('app.db');
db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
const store = new SqliteVersionStore(db);
store.createTables();
```

**`MemoryVersionStore`** is the default. It suits data that lives in code or configuration of a single process. Every
restart begins a new epoch, so clients download everything once.

For another database, implement `VersionStore`. Four methods are required, the others are optional.

## Detecting changes

### Explicitly

Change the data and its version in the same transaction:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
  await sync.bump('countries', { tx });
});
```

`sync.transaction()` commits, or rolls back if the function throws, and announces the change right after the commit. If you
run transactions yourself, pass the client they run on:

```ts
await client.query('BEGIN');
await client.query('DELETE FROM countries WHERE code = $1', [code]);
await sync.bump('countries', { tx: client });
await client.query('COMMIT');
sync.nudge(); // optional, otherwise the change is found within a second
```

`sync.bump('departments', { partition: 42, tx })` changes one partition, without `partition` or with `null` all of them.
Outside of a transaction, `bump()` throws: a version that becomes visible before its data would make clients keep old data.

With SQLite, everything is synchronous, the function given to `transaction()` too:

```ts
sync.transaction((tx) => {
  tx.prepare('UPDATE countries SET name = ? WHERE code = ?').run(name, code);
  sync.bump('countries', { tx });
});
```

If you write `BEGIN` and `COMMIT` yourself, do not wait for anything in between. Loaders on the same connection would see what
is not committed yet.

### With an ORM

`tx` can be anything with a method `query(text, values)` that runs a statement of PostgreSQL inside of the transaction and
returns its rows. The `EntityManager` of TypeORM has one. For others, a function of one line connects them, here for Prisma:

```ts
await prisma.$transaction(async (transaction) => {
  await transaction.country.update({ where: { code }, data: { name } });
  await sync.bump('countries', {
    tx: { query: (text, values = []) => transaction.$queryRawUnsafe(text, ...values) },
  });
});
```

Only `pg` is part of our tests.

### With triggers

There is no counterpart to `track()` of the Python library, because there is no ORM that everybody uses. Triggers do the
same for all of them, and also notice changes by other services, scripts and people:

```ts
import { postgresTriggers } from '@synclith/server/postgres';

for (const statement of postgresTriggers({
  table: 'departments',
  dataset: 'departments',
  partitionColumn: 'org_id',
})) {
  await pool.query(statement);
}
```

Put the statements into a migration. They fire once per SQL statement, not once per row. Use either triggers or `bump()` for
a table.

### Finding changes nobody has reported

A change that bypasses all of this keeps its version. Clients keep the old data, the memory of the server does too, and
`requireCurrent()` accepts it. An audit finds such changes. It calls the loaders again and compares the result with what this
process has delivered under the same version:

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  auditIntervalMs: 600_000,
});
```

While clients are connected by WebSocket, everything in memory is audited every ten minutes. For whatever has changed without a new
version, this counts `unreported_changes` and calls `onError`, again each time until there is a new version. Find out who has written
to the table, and add `bump()` or a trigger there.

With `auditRepair: true`, the audit creates the missing version itself, and clients replace their copies. Take it as a safety net
and not as a way to detect changes: until the next audit, everybody works with outdated data.

In a test, call the audit yourself. This shows whether an import, a script or an admin tool reports its changes:

```ts
import assert from 'node:assert/strict';

await sync.fetch(user, 'countries'); // now there is something to compare with
await runNightlyImport();
assert.deepEqual(await sync.audit(), []);
```

What to know about audits:

- They cover what this process has in memory. A change made before it has delivered a dataset, or right before a restart, goes
  unnoticed. `payloadCacheSize` must not be 0.
- A loader has to return the same for the same data, so sort in the query. If only the order differs, or the result is another
  one a second later, an audit cannot tell. It counts `audits_inconclusive`.
- What changes with time but more slowly, such as the current date, looks like a change nobody has reported. Leave it out.
- Regular audits call loaders outside of any request, one after the other, for every dataset, partition and scope in memory. A
  loader has to get by with its view. What a middleware keeps elsewhere, such as the current tenant, is not there.
- A loader that takes longer than a minute counts as failed, and is left out until it has returned. While two of them have not
  returned, audits call no others and fail, `audit()` too. A source that no longer answers therefore costs a few connections at most.
- `audit()` returns what has certainly changed. Loaders that fail and audits without a result are not in the list, but in
  `onError` and in the counters.
- To repair something, a version store of your own needs the method `bumpAlone()`.

## Permissions

Permissions are evaluated for every request. To make a change take effect in open pages at once, announce it in its
transaction:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE users SET role = $1 WHERE id = $2', ['auditor', user.id]);
  await sync.accessChanged(sync.identity(user), { tx });
});
```

## Critical operations

```ts
import { StaleReferenceError } from '@synclith/server';

app.post('/api/invoices', async (request, response) => {
  await sync.transaction(async (tx) => {
    await sync.requireCurrent(user, request.body.versions, { datasets: ['tax-rates'], tx });
    // Read the rate, calculate, insert the invoice.
  });
  response.sendStatus(201);
});

app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
  if (error instanceof StaleReferenceError) response.status(error.status).json(error.toJSON());
  else next(error);
});
```

Call it first in the transaction and list everything the operation depends on. It throws if a version is missing or
outdated, or if the user has lost access. The versions cannot change until the transaction ends.

Avoid changing a dataset in the same transaction that has checked it. Two such transactions at once would wait for each other,
and PostgreSQL would cancel one of them.

## Frameworks

The library itself knows no framework. Small adapters connect it to all of them.

**Express, NestJS, Connect, `node:http`:** `createNodeHandler` from `@synclith/server/node`. A body that `express.json()`
has already read is no problem. In NestJS, call `app.use('/api/synclith', handler)` in `main.ts`.

**Hono, Next.js, Bun, Deno:** `createFetchHandler` from `@synclith/server/fetch` takes a `Request` and returns a `Response`:

```ts
import { createFetchHandler } from '@synclith/server/fetch';
import { Hono } from 'hono';

const app = new Hono();
const handler = createFetchHandler(sync, {
  basePath: '/api/synclith',
  authenticate: (request) => userFromCookie(request.headers.get('cookie') ?? undefined),
});
app.all('/api/synclith/*', (c) => handler(c.req.raw));
```

**Fastify:** `createFastifyPlugin` from `@synclith/server/fastify` brings all endpoints, including the one for WebSockets. For
that, it needs `@fastify/websocket`, registered before it:

```ts
import websocket from '@fastify/websocket';
import { createFastifyPlugin } from '@synclith/server/fastify';
import fastify from 'fastify';

const app = fastify();
await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
await app.register(
  createFastifyPlugin(sync, {
    authenticate: (request) => userFromCookie(request.headers.cookie),
  }),
  { prefix: '/api/synclith' },
);
```

Hooks of your application run before `authenticate`, so `request.cookies` is there if you use `@fastify/cookie`. Two things to
know:

- While a WebSocket is open, `authenticate` is called again and again with the request that opened it. Look the user up each
  time. If it returned what a hook has stored once, such as `request.user`, someone who has signed out would stay connected.
- Without `maxPayload`, `@fastify/websocket` accepts messages of 100 MB, from anybody.

To do without WebSockets, pass `webSocket: false` and leave out `@fastify/websocket`.

**Everything else:** `createProtocolHandler` works with plain values. `authenticate` gets whatever you pass as the second
argument:

```ts
import { createProtocolHandler } from '@synclith/server';

interface Incoming {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

const answer = createProtocolHandler(sync, {
  basePath: '/api/synclith',
  authenticate: (request: Incoming) => userFromCookie(request.headers['cookie']),
});

export async function handle(request: Incoming) {
  const { status, headers, body } = await answer(
    {
      method: request.method,
      path: request.url,
      header: (name) => request.headers[name],
      json: () => request.body,
    },
    request,
  );
  return { status, headers, body }; // the way your framework wants it
}
```

`authenticate` returns the user, or `null` if nobody is signed in. An error with the status 401 or 403 means the same. All
other errors are reported to `onError`, and the client gets the status 500 without details. Responses compress well. Let your
proxy do it.

## WebSockets

`attachWebSocket` accepts connections at `<basePath>/events`. Middleware of your framework does not see them, so
`authenticate` has to work with the headers of the request. The plugin for Fastify needs none of this: it accepts connections by
itself, hooks see them like any other request, and options such as `allowedOrigins` are the same. If users authenticate with a header, use the token from the
first message instead, because browsers cannot set headers on WebSockets:

```ts
const detach = attachWebSocket(server, sync, {
  basePath: '/api/synclith',
  authenticate: (_request, token) => userFromToken(token),
  allowedOrigins: ['https://app.example.com'],
});

process.on('SIGTERM', () => {
  detach(); // clients connect to the next process
  server.close();
});
```

By default, only pages from the origin that serves the application may connect. A proxy has to pass the original `Host`
on. [Why](security.md#websocket)

`serveWebSocket` from the same module takes a socket that has been accepted already, for example by a `WebSocketServer` of
your own. For sockets that do not come from `ws`, there is `openSocketSession` in `@synclith/server`.

**Does the server have other WebSockets already?** Then use one of these two instead of `attachWebSocket`. Node.js asks every
library about every connection, and many of them also answer for addresses that are not theirs. Two answers to the same connection
break it, or end the process.

Without WebSockets, everything works as well. Set `channel: false` in the client, and it polls.

## Using a WebSocket you already have

```ts
const connection = sync.connect(
  user,
  (message) => socket.send(JSON.stringify({ synclith: message })),
  { reauthenticate: () => userFromCookie(request.headers.cookie) },
);
socket.on('close', () => connection.close());
// Without notifications, the client must not believe that it is connected.
void connection.closed.then((reason) => socket.close(reason === 'revoked' ? 4401 : 1011));
```

The first message is `ready`, after it come only changes. The [client guide](client.md#using-a-websocket-you-already-have)
shows the other half.

## Together with Python

Servers in both languages can use the same database and serve the same clients, for example while an application moves from
one to the other. They need

- the same `secret`,
- the same names, `schema`, `partition` and `scope` for each dataset, and the same `identify`,
- loaders that return the same data.

A change committed by one is then announced by the other, and clients do not notice which one they talk to. The tests cover
this for PostgreSQL and SQLite.

## Several server processes

All processes use the same database and the same `secret`. Each one looks at the version table once per second (`pollIntervalMs`)
while clients are connected to it, so changes made by another process are announced within about a second.

### Signals of PostgreSQL

With PostgreSQL, processes can tell each other about a change at once:

```ts
const store = new PostgresVersionStore(pool, { notify: true });
```

The transaction that changes a version then announces it with `NOTIFY`, and every process that has clients listens. In
[our measurement](benchmarks.md#between-processes), this takes a few milliseconds instead of half a second. Polling goes on, and finds
whatever could not be heard. You can make it rarer, with `pollIntervalMs: 30_000` for example, but only once all processes and triggers send signals. Until then, a change without
a signal takes that long. Afterwards, that happens only if a signal was lost.

- All processes need the option, also those that only write. Pass it to [`postgresTriggers()`](#with-triggers)
  as well, with `store: { notify: true }`, and create the triggers again.
- Listening keeps one connection of the pool for each store while clients are connected, so allow for one more. A
  pool with `max: 1` is refused. The connection has to lead to PostgreSQL directly, or through a pooler in session mode. PgBouncer in transaction mode loses
  signals. Synclith notices that, reports it, and counts `listen_failures`.
- `pool.end()` waits for this connection. When shutting down, close the WebSockets first.
- PostgreSQL does not allow `NOTIFY` in transactions with a two-phase commit. With this option, such a transaction fails at
  `PREPARE TRANSACTION` if it changes a version, also through a trigger.
- PostgreSQL commits transactions with `NOTIFY` one after the other, in the whole database. Reference data changes too rarely for that to
  matter. For [triggers](#with-triggers) on tables that are written all the time, it does.
- The database user needs no additional privileges.
- A signal says nothing about what has changed. Whoever may connect to the database can send one. All it causes is a look at the
  version table.

With another database, or messaging of your own, call `sync.nudge()` when it reports a change.

## Monitoring

`sync.metrics.snapshot()` returns counters of this process, and `onEvent` reports them one by one. The names are the
[same as in Python](server.md#monitoring).

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  onEvent: (name, { amount }) => events.labels(name).inc(amount),
  onError: (error, message) => logger.error({ error }, message),
});
```

`onError` receives what nobody waits for, such as the failure of a loader. By default, it goes to `console.error`.
`sync.connections.length` is the number of clients connected right now.

## Options

| Option                     | Default         | Meaning                                                                                                                              |
| -------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `store`                    | memory          | Where revisions live                                                                                                                 |
| `identify`                 | required        | Stable identity of a user, including the tenant                                                                                      |
| `secret`                   |                 | Key for the digests that browsers get to see. Set it.                                                                                |
| `payloadCacheSize`         | 256             | Serialized datasets kept in memory. They are keyed by version, so a new version is always loaded.                                    |
| `maxConcurrentLoads`       | 8               | Loaders running at the same time. Keep it below the size of your connection pool.                                                    |
| `pollIntervalMs`           | 1000            | Time between looks at the version table                                                                                              |
| `heartbeatIntervalMs`      | 20 000          | Time between messages on idle connections                                                                                            |
| `reauthenticateIntervalMs` | 60 000          | Time until the credentials of a connection are checked again                                                                         |
| `auditIntervalMs`          | 0               | Time until what is in memory is [audited](#finding-changes-nobody-has-reported) again, while clients are connected. 0 disables them. |
| `auditRepair`              | `false`         | These audits create a new version for what they find. If you call one yourself: `audit({ repair: true })`                            |
| `onEvent`                  |                 | Receives every metric                                                                                                                |
| `onError`                  | `console.error` | Receives errors nobody waits for                                                                                                     |

**After restoring a database backup**, call `await sync.rotateEpoch()`. Revisions would otherwise repeat with different
content, and clients could not tell.
