# Changelog

All packages share this file and their version number. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## 1.4.0 - 2026-12-24

### Added

- Servers: with PostgreSQL, **processes tell each other about changes at once**, instead of within a second. The option is
  `notify=True` of `SQLAlchemyVersionStore` in Python and `notify: true` of `PostgresVersionStore` in Node.js, and it is off by
  default. It uses `LISTEN` and `NOTIFY`, takes one more connection per process while clients are connected, and works between both
  languages. Polling goes on in case a signal is lost. A connection that delivers nothing, for example through PgBouncer in
  transaction mode, is noticed and reported. New counters: `signals` and `listen_failures`. Turn it on in every
  process, also in those that only write, and create the triggers of Synclith again if you use them.

### Fixed

- Servers: a client that connected in the very moment in which its partition changed, as the only one of that partition, was told
  only with the next regular poll
- Servers: after an outage of the database, a change that was reported meanwhile is announced within a second, however rare polls are

The clients are the same as in 1.3.0.

## 1.3.0 - 2026-12-24

### Added

- Servers: **audits** find data that was changed without a new version, which clients and the server itself could not notice
  before. `sync.audit()` loads what the server keeps in memory once more and compares. It can run regularly, with
  `audit_interval` in Python and `auditIntervalMs` in Node.js, and create the missing version, with `audit_repair` and
  `auditRepair`. Both are off by default. To repair something, a version store of your own needs the method `bump_alone()` or
  `bumpAlone()`. New counters: `audits`, `audit_failures`, `unreported_changes` and `audits_inconclusive`.

### Changed

- The browser tests run in Firefox and WebKit as well, for every change. Neither needed a change of the client.

### Fixed

- Documentation: `missedUpdates` does not reveal writers that bypass change detection. Their changes have no version that a
  client could miss. `unreported_changes` does.

The clients are the same as in 1.2.0.

## 1.2.0 - 2026-12-24

### Added

- Node.js: **`@synclith/server/fastify`**, a plugin for Fastify 5 with all endpoints, including the one for WebSockets. It works
  with hooks and decorators of the application, below any prefix, and leaves its content type parsers alone. Connecting
  Fastify with `createProtocolHandler` still works.

### Changed

- All packages on npm are built and published by GitHub again, with a signed provenance. The three that were new in 1.1.0 did
  not have one yet, and neither had `synclith` 1.1.0.

### Fixed

- Node.js: a request body that arrives in thousands of tiny pieces no longer takes a hundred times its size in memory. Somebody
  who had signed in could exhaust the memory of the server that way
- Node.js: a middleware may pause the request or set its encoding. Such requests were never answered, or refused as too large
- Node.js: a `Vary` header set before, for example by a middleware for CORS, is kept

The clients and the package for Python are the same as in 1.1.0.

## 1.1.0 - 2026-12-24

Synclith becomes an ecosystem: any client works with any server. Three new packages on npm, one documented protocol, and a
test suite that every implementation has to pass.

### Added

- **`@synclith/react`**: hooks for React 18 and 19
- **`@synclith/server`**: the server for Node.js, with the features of the Python library. Triggers take the place of
  `track()`. Adapters for `node:http` (Express,
  NestJS), `fetch` (Hono, Next.js) and `ws`, and version stores for PostgreSQL and SQLite. It can share a database with
  servers in Python.
- **`@synclith/vue`**: the composables, which were part of `synclith` before
- Client: `observeDataset`, `observeDatasets` and `observeStatus`, for integrations with other frameworks
- The protocol has a JSON Schema, and describes digests, tables and caching. Vectors and a conformance suite are in the
  repository.
- Examples with Vue and React, Express and FastAPI, in all combinations

### Changed

- Client: the core no longer contains anything about Vue. `synclith/vue` still works and has the same content as
  `@synclith/vue`. It will be removed in 2.0, so please change the import.

### Fixed

- Client: `verify-first` data is withheld once its confirmation has lapsed, also if the session was refused meanwhile
- Client: a dataset that is needed only after the session was refused reports `unauthorized` instead of loading forever
- Client: a listener that another one has just removed is no longer called
- Vue: data that is `null` is shown as `null` and not replaced by the fallback
- Vue: on a server, components render the state before signing in and never what somebody has activated there. They leave
  no subscriptions behind. In the browser, they are hydrated with the same state and show the data right afterwards
- Python: a dataset registered while clients are connected is announced to them at once. One that is registered again under
  the same name no longer gets the cached data of its predecessor
- Python: permissions that change while a connection is being authenticated are no longer missed until the next check, and
  credentials are checked after `reauthenticate_interval` even if heartbeats are rarer
- Python: a slow look at the version table no longer announces older versions to clients that have just connected, and one
  that never ends no longer stops all notifications
- Python: `require_current()` and `bump()` can no longer wait for each other while a dataset has never been changed, and
  several processes can create the tables at the same moment
- Python: triggers for tables with long names in other scripts get names of their own. Create them again if you have some
- Python: numbers as keys in a scope are sorted as text, as the protocol says. Clients download such datasets once more
- Python: a scope that the application changes while a loader waits no longer affects what others receive
- Python: names with half of a surrogate pair, `NaN` in a request and `true` as version of the protocol are handled as the
  protocol says

## 1.0.1 - 2026-12-23

First version on PyPI. The code is the same as in 1.0.0.

### Changed

- Both packages link to the website, https://synclith.devbreak.dev

## 1.0.0 - 2026-12-23

First version on npm.

### Fixed

- Server: `POST /sync` and the WebSocket hello refuse deeply nested JSON instead of failing with a server error
- Server: `GET /datasets/{name}` recognizes weak validators and lists in `If-None-Match`, so `304` also works behind
  a proxy that compresses responses
- Server: a client that connects while the hub reads versions is no longer told an older version of its partition
- Server: the WebSocket refuses a hello whose token is not text, and an origin without a host never matches
- Server: `allowed_origins` given as a single string is one origin. It used to be searched for the origin, so
  `https://app.example.co` passed where `https://app.example.com` was allowed
- Client: keeps polling every `fallbackIntervalMs` while the WebSocket cannot connect. Every attempt to connect
  used to start the interval again, so it hardly ever ran out
- Client: a copy taken over from another tab right after reconnecting is confirmed with one request instead of
  staying unconfirmed until the next periodic check
- Client: a dataset the server has withdrawn is not brought back by what another tab stores late, and its stored
  copy is deleted even if it was never read into memory
- Client: a connection that is accepted and dropped at once keeps backing off instead of returning several times a
  second
- Client: `Infinity` and other durations above 24.8 days in `fallbackIntervalMs`, `revalidateIntervalMs` and
  `confirmationTtlMs` no longer make their timers run in a loop
- Client: a validator that ends the session does not leave the data it was given in the next one
- Client: dataset options that are present but `undefined` keep their defaults
- Client: a tab message that cannot be sent does not keep `deactivate()` from clearing the state, and a channel
  closed by a listener while it reports a loss does not try again

## 0.1.0

First version. Never published.

### Client

- Cache in IndexedDB with atomic conditional writes, isolated by user context
- Freshness checks and downloads in one request, merged and deduplicated
- Notifications over WebSocket, an existing connection, or polling
- Cooperation between tabs
- Policies `cache-first` and `verify-first`, validation, and structure versions
- Composables for Vue 3, and bindings for existing Pinia and Vuex stores
- Metrics and events

### Server

- Datasets with partitions, scopes and access rules
- Versions stored in PostgreSQL or SQLite, in the same transaction as the data
- Change tracking for SQLAlchemy, and triggers for PostgreSQL
- Notifications derived from committed state, across several processes
- Protection of critical operations against outdated data
- Endpoints for Starlette and FastAPI
