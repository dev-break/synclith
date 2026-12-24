# Limitations and roadmap

## Limitations

**Size.** Datasets are transferred and held in memory as a whole. A few thousand rows are fine. For tens of thousands,
search on the server is the better solution.

**Databases.** PostgreSQL and SQLite, in Python with SQLAlchemy. Others need their own version store.

**Python frameworks.** The endpoints are written for ASGI. For WSGI applications such as classic Django or Flask, the HTTP part
can be connected with a few lines, but WebSockets need an ASGI process.

**Change tracking in Node.js.** Nothing watches your ORM. Call `bump()` in your transactions, or let triggers do it, which
exist for PostgreSQL only.

**Several processes.** Tested with two processes on one machine, on PostgreSQL and SQLite. Not tested: many processes
under load, databases spread over regions, failover.

**Delay between processes.** Up to one second by default, because processes look at the version table instead of
being notified.

**Changes nobody reports.** A change that bypasses `track()`, `bump()` and triggers is invisible to clients, and to the
response cache of the server. This is the most likely mistake in an integration. [Audits](server.md#finding-changes-nobody-has-reported) find
such changes, but later, and only for data that the process has in memory.

**The first load.** With nothing cached, Synclith saves requests but still needs one round trip and the queries.
See the [benchmarks](benchmarks.md).

**Sensitive data.** Browser storage protects nothing from someone who controls the browser. See [Security](security.md).

**Older frameworks.** The composables need Vue 3.3, the hooks React 18. With older versions, the client works with `bindDatasets`.

**Demo applications.** SQLite and a single process each. They are meant for demonstration, not as a template for
scaling.

**Not proven in production yet.** All measurements come from our demo applications.

## Roadmap

Ideas, in the order in which we would approach them. None is promised.

1. `LISTEN`/`NOTIFY` as an optional signal between processes, to remove the delay
2. A version store for MySQL and MariaDB
3. A ready-made module for NestJS
4. One WebSocket shared by all tabs, using a `SharedWorker` where available
5. An integration for Django
6. Deltas for datasets above a certain size

## Will not be added

- **Writing through the cache.** Synclith reads. Changes go through your API, with your rules.
- **General-purpose caching.** For lists that users filter and page through, TanStack Query and similar libraries are
  the right choice. They work well next to Synclith.
