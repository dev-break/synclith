# Server guide

This page is about the Python library. There is [another one for Node.js](server-node.md).

- [Datasets](#datasets)
- [Version stores](#version-stores)
- [Detecting changes](#detecting-changes)
- [Permissions](#permissions)
- [Critical operations](#critical-operations)
- [Endpoints](#endpoints)
- [Using a WebSocket you already have](#using-a-websocket-you-already-have)
- [Several server processes](#several-server-processes)
- [Monitoring](#monitoring)
- [Options](#options)

## Datasets

```python
@sync.dataset(
    "price-lists",
    schema=2,  # structure of the data
    partition=lambda user: str(user.org_id),  # versioned separately per organization
    scope=lambda user: user.role,  # content depends on the role
    access=lambda user: user.can_see_prices,  # otherwise the dataset does not exist
)
def price_lists(view):
    with SessionLocal() as session:
        return load_price_lists(session, org_id=int(view.partition), role=view.scope)
```

A loader returns anything `json.dumps` accepts. It may be `async`; other functions run in a worker thread. A
loader for data that is the same for everyone takes no argument.

**What belongs where?**

| The data                                      | Use                                                     |
| --------------------------------------------- | ------------------------------------------------------- |
| is the same for everyone                      | nothing                                                 |
| belongs to a tenant                           | `partition`. A change affects only that tenant.         |
| differs by role, language, set of permissions | `scope`. Any JSON value, sets included.                 |
| differs for every user                        | `scope=lambda user: user.id`, or do not cache it at all |
| must not be seen by some users                | `access`                                                |

Loaders receive the partition and the scope in a `View`, and never the user. [Why](security.md#loaders-cannot-leak-between-users)

Increase `schema` when the structure changes in a way that old frontends cannot handle.

## Version stores

**`SQLAlchemyVersionStore`** keeps revisions next to your data, in PostgreSQL or SQLite. Other databases are
rejected, because upserts and locks behave differently there and we have not tested them.

It needs two small tables. Create them with `store.create_tables()`, with `await store.create_tables_async()` for
async engines, or with Alembic:

```python
store = SQLAlchemyVersionStore(engine, metadata=Base.metadata)  # autogenerate finds the tables
```

**`MemoryVersionStore`** is the default. It suits data that lives in code or configuration of a single process.
Every restart begins a new epoch, so clients download everything once. It refuses to join a database
transaction, because it could not keep the version and the data consistent.

## Detecting changes

### Automatically, with SQLAlchemy

```python
from synclith.sqlalchemy import track

track(
    sync,
    SessionLocal,
    {
        Country: "countries",
        Department: ("departments", "org_id"),  # partitioned by this column
    },
)
```

This covers `session.add()`, changed attributes, `session.delete()`, and ORM-enabled `insert()`, `update()` and
`delete()` statements. Your business logic does not change. One transaction produces one new version, and a
rolled back one produces none.

With async sessions, pass the class of the underlying sync sessions:

```python
class SyncSession(Session):
    pass


SessionLocal = async_sessionmaker(engine, sync_session_class=SyncSession)
track(sync, SyncSession, {Country: "countries"})
```

### Explicitly

`track()` does not see textual SQL, Core statements on tables and the legacy `Session.bulk_*` methods. Say so
yourself, in the same transaction:

```python
with SessionLocal.begin() as session:
    session.execute(text("UPDATE countries SET name = upper(name)"))
    sync.bump("countries", tx=session)
```

`sync.bump("departments", partition="42", tx=session)` changes one partition, without `partition` all of them. With
an async session: `await session.run_sync(lambda s: sync.bump("countries", tx=s))`.

### With triggers

If other services, scripts or people write to the table as well, let PostgreSQL do it:

```python
from synclith.sqlalchemy import postgres_triggers

for statement in postgres_triggers(store, "departments", "departments", partition_column="org_id"):
    connection.exec_driver_sql(statement)
```

Put the statements into a migration. The triggers fire once per SQL statement, not once per row. Use either triggers or
`track()` for a table.

### Finding changes nobody has reported

A change that bypasses all of this keeps its version. Clients keep the old data, the memory of the server does too, and
`require_current()` accepts it. An audit finds such changes. It calls the loaders again and compares the result with what this
process has delivered under the same version:

```python
sync = Synclith(store, identify=identify, audit_interval=600)
```

While clients are connected by WebSocket, everything in memory is audited every ten minutes. For whatever has changed without a new
version, this counts `unreported_changes` and logs a warning, again each time until there is a new version. Find out who has written
to the table, and add `track()`, `bump()` or a trigger there.

With `audit_repair=True`, the audit creates the missing version itself, and clients replace their copies. Take it as a safety net
and not as a way to detect changes: until the next audit, everybody works with outdated data.

In a test, call the audit yourself. This shows whether an import, a script or an admin tool reports its changes:

```python
async def test_nightly_import_reports_its_changes():
    await sync.fetch(user, "countries")  # now there is something to compare with
    run_nightly_import()
    assert await sync.audit() == []
```

What to know about audits:

- They cover what this process has in memory. A change made before it has delivered a dataset, or right before a restart, goes
  unnoticed. `payload_cache_size` must not be 0.
- A loader has to return the same for the same data, so sort in the query. If only the order differs, or the result is another
  one a second later, an audit cannot tell. It counts `audits_inconclusive`.
- What changes with time but more slowly, such as the current date, looks like a change nobody has reported. Leave it out.
- Regular audits call loaders outside of any request, one after the other, for every dataset, partition and scope in memory. A
  loader has to get by with its view. What a middleware keeps elsewhere, such as the current tenant, is not there.
- A loader that takes longer than a minute counts as failed, and is left out until it has returned. While two of them have not
  returned, audits call no others and fail, `audit()` too. A source that no longer answers therefore costs a few connections at most.
- `audit()` returns what has certainly changed. Loaders that fail and audits without a result are not in the list, but in
  the log and in the counters.
- To repair something, a version store of your own needs the method `bump_alone()`.

## Permissions

Permissions are evaluated for every request, so nobody receives anything they may not see. To make a change
take effect in open pages at once, announce it in its transaction:

```python
with SessionLocal.begin() as session:
    user.role = "auditor"
    sync.access_changed(sync.identity(user), tx=session)
```

## Critical operations

```python
with SessionLocal.begin() as session:
    sync.require_current(user, body.versions, datasets=["tax-rates", "categories"], tx=session)
    ...
```

Call it first in the transaction and list everything the operation depends on. It raises `StaleReferenceError`
if a version is missing or outdated, or if the user has lost access. The versions cannot change until the
transaction ends.

It checks that the client was up to date. It does not check whether the operation is allowed or its values
make sense. Do that as before.

Avoid changing a dataset in the same transaction that has checked it. Two such transactions at once would
wait for each other, and PostgreSQL would cancel one of them.

## Endpoints

```python
app.mount("/api/synclith", create_app(sync, authenticate=current_user))
```

`authenticate` receives a Starlette `HTTPConnection`, that is, a request or a WebSocket, and returns your user. `None`, or
an `HTTPException` with status 401 or 403, means "not signed in". It may be sync or async.

If users authenticate with a header, provide the variant for WebSockets too:

```python
create_app(
    sync,
    authenticate=lambda connection: user_from_header(connection.headers.get("authorization")),
    authenticate_socket=lambda socket, token: user_from_token(token),
    allowed_origins={"https://app.example.com"},
)
```

Responses compress well. Let your proxy do it, or add Starlette's `GZipMiddleware`.

**Other frameworks.** `create_app()` returns an ASGI application that can run beside Django or another framework
behind the same proxy. To write your own endpoints, use `await sync.handle_sync(user, json_body)`, which returns
the serialized answer and raises `ProtocolError`, and the connection below.

## Using a WebSocket you already have

```python
@app.websocket("/ws")
async def websocket(socket: WebSocket):
    await socket.accept()
    user = await authenticate(socket)

    async def send(message: dict) -> None:
        await socket.send_json({"synclith": message})

    async def user_again() -> User | None:
        return await authenticate(socket)

    async with sync.connect(user, send, reauthenticate=user_again) as connection:

        async def close_socket() -> None:
            # Without notifications, the client must not believe that it is connected.
            await connection.closed.wait()
            await socket.close(4401 if connection.revoked else 1011)

        closing = asyncio.create_task(close_socket())
        try:
            async for message in socket.iter_json():
                ...  # your messages, as before
        finally:
            closing.cancel()
```

`sync.connect()` sends `ready` immediately and then only changes. The [client guide](client.md#using-a-websocket-you-already-have)
shows the other half.

## Several server processes

All processes have to use the same database for the `SQLAlchemyVersionStore`, and the same `secret`. Nothing else is
needed. Each process looks at the version table once per second (`poll_interval`) while clients are connected to
it, so changes made by another process are announced within about a second.

This has been tested with two processes sharing PostgreSQL, and sharing SQLite. It has not been tested with
large clusters.

### Signals of PostgreSQL

With PostgreSQL, processes can tell each other about a change at once:

```python
store = SQLAlchemyVersionStore(engine, notify=True)
```

The transaction that changes a version then announces it with `NOTIFY`, and every process that has clients listens. In
[our measurement](benchmarks.md#between-processes), this takes a few milliseconds instead of half a second. Polling goes on, and finds
whatever could not be heard. You can make it rarer, with `poll_interval=30` for example, but only once all processes and triggers send signals. Until then, a change without
a signal takes that long. Afterwards, that happens only if a signal was lost.

- All processes need the option, also those that only write. Create [triggers](#with-triggers) again after
  changing it.
- Listening takes one connection per process while clients are connected, in addition to the pool. It works with psycopg,
  psycopg2 and asyncpg. The connection has to lead to PostgreSQL directly, or through a pooler in session mode. PgBouncer in transaction mode loses
  signals. Synclith notices that, reports it, and counts `listen_failures`.
- PostgreSQL does not allow `NOTIFY` in transactions with a two-phase commit. With this option, such a transaction fails at
  `PREPARE TRANSACTION` if it changes a version, also through a trigger.
- PostgreSQL commits transactions with `NOTIFY` one after the other, in the whole database. Reference data changes too rarely for that to
  matter. For [triggers](#with-triggers) on tables that are written all the time, it does.
- The database user needs no additional privileges.
- A signal says nothing about what has changed. Whoever may connect to the database can send one. All it causes is a look at the
  version table.

With another database, or messaging of your own, call `sync.nudge()` when it reports a change.

## Monitoring

`sync.metrics.snapshot()` returns counters of this process. `on_event` reports them one by one:

```python
from prometheus_client import Counter

EVENTS = Counter("synclith_events_total", "What Synclith does", ["event"])

sync = Synclith(
    store,
    identify=identify,
    on_event=lambda name, details: EVENTS.labels(name).inc(details["amount"]),
)
```

| Counter                                                                                             | Meaning                                                                                                                           |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `sync_requests`                                                                                     | Requests to `/sync`                                                                                                               |
| `datasets_current`, `datasets_changed`, `datasets_ahead`, `datasets_unavailable`                    | Results per dataset                                                                                                               |
| `loads`, `load_seconds`, `load_failures`                                                            | Loader calls                                                                                                                      |
| `payload_cache_hits`                                                                                | Answers without a loader call                                                                                                     |
| `connections_opened`, `connections_closed`, `connections_revoked`                                   | WebSockets                                                                                                                        |
| `notifications_sent`, `notifications_failed`                                                        | Delivery                                                                                                                          |
| `polls`, `poll_failures`                                                                            | Looks at the version table                                                                                                        |
| `signals`, `listen_failures`                                                                        | [Signals](#signals-of-postgresql) heard, including those of this process and one when listening begins, and failures to hear them |
| `context_mismatches`, `unauthenticated_requests`, `unauthenticated_connections`, `rejected_origins` | Refused                                                                                                                           |
| `stale_operations_rejected`                                                                         | Operations stopped by `require_current()`                                                                                         |
| `audits`, `audit_failures`                                                                          | Views that were [audited](#finding-changes-nobody-has-reported), and audits that failed                                           |
| `unreported_changes`, `audits_inconclusive`                                                         | What they have found                                                                                                              |

`len(sync.connections)` is the number of clients connected right now. Worth an alert: `load_failures`, `poll_failures`, `listen_failures`, `audit_failures`, `unreported_changes`, and `rejected_origins`, which usually points to a misconfigured proxy.

## Options

| Option                    | Default  | Meaning                                                                                                                                 |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                   | memory   | Where revisions live                                                                                                                    |
| `identify`                | required | Stable identity of a user, including the tenant                                                                                         |
| `secret`                  |          | Key for the digests that browsers get to see. Set it.                                                                                   |
| `payload_cache_size`      | 256      | Serialized datasets kept in memory. They are keyed by version, so a new version is always loaded.                                       |
| `max_concurrent_loads`    | 8        | Loaders running at the same time. Keep it below the size of your connection pool.                                                       |
| `poll_interval`           | 1.0      | Seconds between looks at the version table                                                                                              |
| `heartbeat_interval`      | 20.0     | Seconds between messages on idle connections                                                                                            |
| `reauthenticate_interval` | 60.0     | Seconds until the credentials of a connection are checked again                                                                         |
| `audit_interval`          | 0        | Seconds until what is in memory is [audited](#finding-changes-nobody-has-reported) again, while clients are connected. 0 disables them. |
| `audit_repair`            | `False`  | These audits create a new version for what they find. If you call one yourself: `audit(repair=True)`                                    |
| `on_event`                |          | Receives every metric                                                                                                                   |

**After restoring a database backup**, call `await sync.rotate_epoch()`. Revisions would otherwise repeat with
different content, and clients could not tell.
