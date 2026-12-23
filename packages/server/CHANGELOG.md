# Changelog

Both packages share this file and their version number. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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
