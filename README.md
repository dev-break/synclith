<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg" />
    <img src="brand/logo.svg" alt="Synclith" height="72" />
  </picture>
</p>

<p align="center"><strong>Reference data. Always in sync.</strong></p>

<p align="center">
  <a href="https://synclith.devbreak.dev">Website</a> ·
  <a href="https://synclith.devbreak.dev/docs/getting-started">Documentation</a> ·
  <a href="https://synclith-demo.devbreak.dev">Live demo</a> ·
  <a href="docs/benchmarks.md">Benchmarks</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/synclith"><img src="https://img.shields.io/npm/v/synclith?logo=npm&label=synclith&color=1b4be6" alt="synclith on npm" /></a>
  <a href="https://www.npmjs.com/package/@synclith/vue"><img src="https://img.shields.io/npm/v/%40synclith%2Fvue?logo=npm&label=vue&color=1b4be6" alt="@synclith/vue on npm" /></a>
  <a href="https://www.npmjs.com/package/@synclith/react"><img src="https://img.shields.io/npm/v/%40synclith%2Freact?logo=npm&label=react&color=1b4be6" alt="@synclith/react on npm" /></a>
  <a href="https://www.npmjs.com/package/@synclith/server"><img src="https://img.shields.io/npm/v/%40synclith%2Fserver?logo=npm&label=server&color=1b4be6" alt="@synclith/server on npm" /></a>
  <a href="https://pypi.org/project/synclith/"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fpypi.org%2Fpypi%2Fsynclith%2Fjson&query=%24.info.version&prefix=v&logo=pypi&logoColor=white&label=PyPI&color=1b4be6" alt="synclith on PyPI" /></a>
</p>

**Synclith is an open-source library that caches reference data in the browser and keeps it in sync with the server.**
Reference data is any data that almost every screen of an application needs and that rarely changes. What exactly it is,
you decide: Synclith keeps whatever your functions on the server return as JSON.

Most applications load this data again after every sign-in and on every page load, although it has rarely changed. The user
waits, and the server repeats the same work. With Synclith, it is shown at once from the browser's own storage. One small
request asks whether it is still current, and only what has changed is downloaded. When somebody changes something later,
open pages update by themselves.

Take one package for the browser and one for the server. Every combination works, because all of them speak the same
[documented protocol](docs/protocol.md) and pass the same [tests](conformance/README.md).

| Package                                                              | For                                                                                            |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [`synclith`](https://www.npmjs.com/package/synclith)                 | The browser, with any framework or none. Fills existing Pinia, Vuex, Redux and Zustand stores. |
| [`@synclith/vue`](https://www.npmjs.com/package/@synclith/vue)       | Composables for Vue 3                                                                          |
| [`@synclith/react`](https://www.npmjs.com/package/@synclith/react)   | Hooks for React 18 and 19                                                                      |
| [`@synclith/server`](https://www.npmjs.com/package/@synclith/server) | Servers in Node.js: Express, Fastify, NestJS, Hono and others, with PostgreSQL or SQLite       |
| [`synclith` on PyPI](https://pypi.org/project/synclith/)             | Servers in Python: FastAPI and Starlette, with SQLAlchemy                                      |

## What it does

- **Shows data without waiting.** Copies live in IndexedDB, one per dataset, and are verified in the background.
- **Transfers only changes.** One request compares all versions and returns what is outdated.
- **Notices changes.** A WebSocket message names the new version. The data never leaves the server unasked.
- **Does not rely on messages.** After lost connections, sleep or a crash, versions are compared again.
- **Never goes backwards.** Late answers cannot replace newer data, neither in memory nor in storage.
- **Shares work between tabs.** One tab downloads, the others take over the result.
- **Keeps users apart.** Every user has a separate cache, checked by the server with each request.
- **Commits data and version together.** Changes that are rolled back are never announced.
- **Finds forgotten changes.** Optional [audits](docs/server.md#finding-changes-nobody-has-reported) notice data that was changed without telling Synclith.
- **Protects critical operations.** The server refuses an invoice with an outdated tax rate, and the client gets the new one.

## Results

Measured with the [demo applications](docs/demos.md) in this repository. The baseline loads the same data in 15 parallel, compressed
requests.

<!-- results:start -->

| 15 datasets, median                       |   Without Synclith | With Synclith |
| ----------------------------------------- | -----------------: | ------------: |
| Page ready, office network, HTTP/2        |             164 ms |        121 ms |
| Page ready, office network, HTTP/1.1      |             272 ms |        129 ms |
| Page ready, mobile network, HTTP/2        |             556 ms |        354 ms |
| Page ready, mobile network, first visit   |             548 ms |        534 ms |
| Reference data requests per page load     |                 15 |             1 |
| Transferred if nothing has changed        |            16.0 kB |        0.6 kB |
| Server CPU per repeated load              |              34 ms |        0.8 ms |
| A change appears after (no added latency) | the next full load |         65 ms |

<!-- results:end -->

The difference is about one network round trip, and more where HTTP/1.1 makes requests wait for each other. On the first visit there is
hardly any. [All results, the method, and how to repeat it](docs/benchmarks.md)

## Quick start

### Server in Python

```bash
pip install "synclith[fastapi,sqlalchemy]"
```

```python
from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app

store = SQLAlchemyVersionStore(engine)
store.create_tables()
sync = Synclith(store, identify=lambda user: f"{user.org_id}:{user.id}", secret=SECRET)


@sync.dataset("countries")
def countries():
    with SessionLocal() as session:
        return [{"code": c.code, "name": c.name} for c in session.scalars(select(Country))]


# From now on, every commit that touches a country creates a new version.
track(sync, SessionLocal, {Country: "countries"})

app.mount("/api/synclith", create_app(sync, authenticate=current_user))
```

### Server in Node.js

```bash
npm install @synclith/server ws pg
```

```js
import { createSynclithServer } from '@synclith/server';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { attachWebSocket } from '@synclith/server/ws';

const store = new PostgresVersionStore(pool);
await store.createTables();
const sync = createSynclithServer({
  store,
  identify: (user) => `${user.orgId}:${user.id}`,
  secret,
});

sync.dataset('countries', async () => (await pool.query('SELECT code, name FROM countries')).rows);

app.use('/api/synclith', createNodeHandler(sync, { authenticate }));
attachWebSocket(server, sync, { basePath: '/api/synclith', authenticate });

// Data and version are committed together, and announced right afterwards.
await sync.transaction(async (tx) => {
  await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
  await sync.bump('countries', { tx });
});
```

### Client with Vue

```bash
npm install synclith @synclith/vue
```

```ts
import { createComposables } from '@synclith/vue';
import { createSynclith } from 'synclith';

interface ReferenceData {
  countries: { code: string; name: string }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {} },
});

export const { useDataset } = createComposables(reference);
```

```ts
// After sign-in. The key comes from sync.context_key(user) on the server.
await reference.activate(contextKey);
```

```vue
<script setup lang="ts">
import { useDataset } from './reference';

const { data: countries, isReady } = useDataset('countries', []);
</script>

<template>
  <select :disabled="!isReady">
    <option v-for="country in countries" :key="country.code">{{ country.name }}</option>
  </select>
</template>
```

### Client with React

```bash
npm install synclith @synclith/react
```

```tsx
import { createHooks } from '@synclith/react';

export const { useDataset } = createHooks(reference); // the same client as above
```

```tsx
import { useDataset } from './reference';

export function CountrySelect() {
  const { data: countries, isReady } = useDataset('countries', []);
  return (
    <select disabled={!isReady}>
      {countries.map(({ code, name }) => (
        <option key={code}>{name}</option>
      ))}
    </select>
  );
}
```

### Existing stores

Your application already has a store? Keep it. This fills it from Synclith, and no component has to change:

```ts
bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []),
});
```

The [getting started guide](docs/getting-started.md) covers sign-out, permissions and critical operations. For an
application that already exists, there is a [plan for adopting Synclith gradually](docs/integration.md). The
[examples](examples/README.md) show one application with Vue and React, and with Express and FastAPI.

## How it works

```mermaid
sequenceDiagram
  participant P as Page
  participant C as Synclith client
  participant S as Synclith server
  participant D as Database

  P->>C: activate(context)
  C->>P: data from IndexedDB, page is ready
  C->>S: POST /sync with 15 versions
  S->>D: current versions?
  S-->>C: 14 current, 1 changed with data
  C->>P: update

  Note over D: somebody commits a change
  D-->>S: version 8 of tax-rates
  S-->>C: WebSocket: tax-rates is at version 8
  C->>S: POST /sync with tax-rates version 7
  S-->>C: data of version 8
  C->>P: update
```

A version is more than a number. It also says for whom the data is, which structure it has, and which database counted.
Only versions that agree in all of this can be compared.

The table with the versions sits next to your data and is changed by the same transactions. Servers watch it to
find out what to announce. So a server that crashes after a commit forgets nothing, and several servers need no message
broker.

More: [Problem analysis](docs/problem.md) · [Architecture](docs/architecture.md) · [Protocol](docs/protocol.md) · [Consistency](docs/consistency.md) · [Security](docs/security.md)

## Demo

Halden, a fictional invoicing back office, exists twice: with and without Synclith, otherwise identical.

- With Synclith: [synclith-demo.devbreak.dev](https://synclith-demo.devbreak.dev)
- Without: [synclith-baseline.devbreak.dev](https://synclith-baseline.devbreak.dev)

No passwords, and every visitor gets a private copy of the data. This is what the application looks like:

| Invoices                                      | An outdated tax rate is refused                                                     |
| --------------------------------------------- | ----------------------------------------------------------------------------------- |
| ![List of invoices](docs/images/invoices.png) | ![The form explains that the rate changed from 20% to 22%](docs/images/refused.png) |

Its Performance Lab shows what happens behind the scenes. You can cut the connection, change data as somebody else or open several
tabs, and watch every request. Here, a page was reloaded: all 15 datasets came from the cache, and one request of 628 bytes
confirmed that they are current.

![Performance Lab after a page reload, with measurements on top, scenarios on the left and a timeline on the right](docs/images/lab.png)

To run both on your computer:

```bash
docker compose up --build
```

The baseline is then at <http://localhost:8080>, the optimized version at <http://localhost:8081>. No database has to be set up. Both can
also be [deployed with Coolify](docs/demos.md#coolify) as separate applications.

## Limitations

- Datasets are transferred as a whole. Thousands of rows are fine, tens of thousands are not.
- The bundled version stores support PostgreSQL and SQLite, in Python through SQLAlchemy.
- Tested with two server processes sharing a database, not with large clusters.
- Browser tests run in Chromium, Firefox and WebKit, but not in Safari itself or on phones.
- IndexedDB is not a safe place for secrets. [What that means](docs/security.md#the-limits-of-browser-storage)

[All limitations and the roadmap](docs/limitations.md)

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, and
[SECURITY.md](SECURITY.md) how to report a vulnerability.

## License

[MIT](LICENSE) © 2026 DevBreak
