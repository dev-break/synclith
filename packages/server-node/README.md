# @synclith/server

The Node.js server of [Synclith](https://synclith.devbreak.dev), which keeps reference data cached in the browser and in sync
with the server. It gives every dataset a version, tells browsers which of their copies are outdated, and notifies them about
committed changes.

Works with Express, Fastify, NestJS, Hono, Next.js and plain `node:http`. Stores versions in PostgreSQL or SQLite, next to
your data. No dependencies.

```bash
npm install @synclith/server ws
```

```ts
import { createSynclithServer } from '@synclith/server';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { attachWebSocket } from '@synclith/server/ws';

const store = new PostgresVersionStore(pool);
await store.createTables();
const sync = createSynclithServer({
  store,
  identify: (user: User) => `${user.orgId}:${user.id}`,
  secret: process.env['SYNCLITH_SECRET']!,
});

sync.dataset('countries', async () => (await pool.query('SELECT * FROM countries')).rows);

const authenticate = (request: IncomingMessage) => userFromCookie(request.headers.cookie);
app.use('/api/synclith', createNodeHandler(sync, { authenticate }));
attachWebSocket(server, sync, { basePath: '/api/synclith', authenticate });

// Data and version are committed together, and announced right afterwards.
await sync.transaction(async (tx) => {
  await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
  await sync.bump('countries', { tx });
});
```

For Fastify, one plugin from `@synclith/server/fastify` brings all of it.

- Changes that are rolled back are never announced.
- Several server processes need no message broker. Some of them may be written in Python.
- `sync.requireCurrent()` protects operations from outdated data.

In the browser, use [`@synclith/react`](https://www.npmjs.com/package/@synclith/react),
[`@synclith/vue`](https://www.npmjs.com/package/@synclith/vue), or [`synclith`](https://www.npmjs.com/package/synclith) alone.

- [Guide](https://github.com/dev-break/synclith/blob/main/docs/server-node.md)
- [Protocol](https://github.com/dev-break/synclith/blob/main/docs/protocol.md)
- [How consistency is guaranteed](https://github.com/dev-break/synclith/blob/main/docs/consistency.md)
- [Example](https://github.com/dev-break/synclith/tree/main/examples)

MIT license © 2026 DevBreak
