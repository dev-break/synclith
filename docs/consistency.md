# Consistency

What can go wrong when many clients, tabs and servers work on copies of the same data, and what
Synclith guarantees.

## The version model

A revision alone is not enough to decide which of two copies is right:

- After restoring a backup, the counter runs through the same numbers again with other content. The
  **epoch** tells them apart.
- After a deployment, the same revision may have another structure. That is the **schema**.
- After a change of role, the same revision may contain other rows. That is the **scope**.

Only copies that agree in all three can be ordered. The rest are incomparable, and Synclith never
pretends otherwise.

A partitioned dataset has a counter per partition and one that all partitions share. Its revision is
the sum of the two. Both only grow, so the sum does too, and a change that affects all partitions is one update.

## Which answer wins

Answers arrive in any order. Before a copy is replaced, one rule is applied, in memory and again inside
the storage transaction:

| New version compared to the present one | Decision                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| newer                                   | accept                                                                                                |
| same                                    | keep, mark as confirmed                                                                               |
| older                                   | discard                                                                                               |
| incomparable                            | accept only if the present copy is the one the request was based on. Otherwise discard and ask again. |

The last row is a compare-and-swap. If something else was stored while the request was running, nobody
can tell which one is right, except the server.

## Server: data and version

**Writing.** `bump()` and `track()` take part in your transaction. Data and version become visible
together or not at all. The row lock of the update makes concurrent changes of a dataset commit in the order
of their revisions.

**Reading.** The version is read _before_ the data. If a change is committed in between, the client gets
newer data under an older version and refreshes once more than necessary. The other way round it would
keep old data under the new version, and nothing would ever repair that.

This assumes that versions and data come from the same database. If your loaders read from a replica,
let the version store read from the same replica.

## Client: one request at a time

Each tab has at most one request under way. Whatever is wanted meanwhile is collected and looked at
afterwards.

```mermaid
sequenceDiagram
  participant S as Server
  participant C as Client
  C->>S: sync {tax-rates: r41}
  Note over S: r42 committed, answer prepared
  S-->>C: changed: tax-rates r43
  Note over C: noted: at least r43 is needed
  S->>C: tax-rates r42
  Note over C: shows r42, r43 still wanted
  C->>S: sync {tax-rates: r42}
  S->>C: tax-rates r43
```

This is what keeps a change announced during a request from being lost, and it merges bursts: ten
notifications result in one request.

## Recovery

Notifications make updates fast. They are not needed for updates to happen. Versions are compared

- when a context is activated,
- when a connection is established or restored,
- when the browser reports to be online again,
- when the user returns to the tab after more than a minute, or without a connection,
- every 5 minutes with a connection, every 30 seconds without,
- whenever the application calls `check()`.

**After a lost connection:**

1. The client reconnects after 0.5 seconds, then after increasing intervals up to 30 seconds. Random
   variation keeps the clients of a restarted server from returning all at once.
2. The server registers the connection first and reads the versions second. A change is therefore either
   included in `ready` or announced afterwards. It cannot fall in between.
3. The client compares `ready` with its copies. If nothing differs, no request is sent at all.
4. Otherwise a single request covers whatever is outdated.

**Silent connections.** After sleep or a change of network, a socket often looks open but is dead. The
server sends something at least every 20 seconds. If nothing arrives for 50 seconds, the client replaces
the connection.

**Upper bound.** If notifications do not work at all, a visible tab learns of a change within 30 seconds
plus one request. Hidden tabs do not poll. They check when the user returns.

## Several tabs

Tabs share IndexedDB. Two browser mechanisms avoid duplicate work:

- A **Web Lock** per context lets one tab talk to the server at a time. The next one looks into storage
  first, finds what the previous one stored and confirmed, and usually needs no request.
- A **BroadcastChannel** message tells other tabs what was stored, so they take it over right away.

Correctness depends on neither. If a message is lost, the tab has its own connection and its own checks.
If locks are missing, tabs send redundant requests, and the storage transaction decides whose answer
stays. A tab that holds the lock for more than five seconds is not waited for.

| Situation                            | What happens                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Tabs start together                  | One downloads. The others take over the result.                                                       |
| A change is announced to all tabs    | One downloads. The others take over the result.                                                       |
| A tab closes during a request        | The browser releases its lock. The next tab proceeds.                                                 |
| Sign-out in one tab                  | The others clear their state at once. A tab that misses it is refused by the server.                  |
| The cache is purged during a request | The answer is not stored. Purging starts a new generation, and writes from an older one are rejected. |

## Critical operations

A copy can be outdated at any moment, even if it was confirmed a moment ago. Operations that must not
rely on outdated data are checked by the server:

```python
with Session.begin() as session:
    sync.require_current(user, body.versions, datasets=["tax-rates"], tx=session)
    ...  # read the rate, calculate, insert the invoice
```

The check locks the version rows until the transaction ends. A concurrent change waits for the operation,
or the operation waits for the change and is then refused. There is no gap between checking and using.

## Guarantees

| Guarantee                                                                                                                                 | Verified by                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Within an epoch, schema and scope, a tab never goes back to an older revision.                                                            | property tests, `chaos.test.ts`                          |
| Storage never replaces a newer revision by an older one, whatever tab writes.                                                             | `storage.test.ts`                                        |
| Every committed change that `track()`, `bump()` or a trigger has reported reaches a visible tab eventually, even without notifications.   | `chaos.test.ts`, `client.test.ts`, `integration.test.ts` |
| No notification is sent for changes that are not committed.                                                                               | `test_sqlalchemy.py`                                     |
| A crash after a commit does not hide the change.                                                                                          | `test_processes.py`                                      |
| Changes committed by one server process reach clients of another.                                                                         | `test_processes.py`, on PostgreSQL and SQLite            |
| An operation accepted by `require_current()` used current data, provided that `track()`, `bump()` or a trigger has reported every change. | `test_sqlalchemy.py`, on PostgreSQL and SQLite           |

## Not guaranteed

- **Simultaneity.** Clients and tabs learn about a change one after another.
- **A consistent set.** Datasets that changed in one transaction are usually requested together, but two
  datasets on screen may briefly come from different moments.
- **Every intermediate version.** Two quick changes may be seen as one.
- **Versions after restoring a backup.** Call `rotate_epoch()` afterwards. Without it, revisions repeat with
  other content, and clients cannot notice.
