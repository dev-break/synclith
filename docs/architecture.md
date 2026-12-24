# Architecture

```mermaid
flowchart TB
  subgraph Browser
    UI[Vue or React components<br/>existing stores] --> C[Synclith client]
    C <--> DB[(IndexedDB)]
    C <-. Web Locks<br/>BroadcastChannel .-> T[Other tabs]
  end
  subgraph Server process
    H[POST /sync] --> S[Synclith server]
    W[WebSocket /events] --> S
    B[Your business logic] -- same transaction --> D
    S --> D[(Your database<br/>data and versions)]
  end
  C -- versions --> H
  H -- only what changed --> C
  W -. new versions, no data .-> C
```

**The client** owns the copies in the browser. It shows them immediately, compares versions with the
server, downloads what is outdated, and tells components about changes. It does not depend on a framework.

**The server library** knows which datasets exist, who may see them, and which version is current.
Loading the data stays the job of your code.

**The version table** sits next to your data and is changed by the same transactions. Everything else
is derived from it.

## Packages

```mermaid
flowchart TB
  V["@synclith/vue"] --> C["synclith (npm)<br/>all logic of the client"]
  R["@synclith/react"] --> C
  C <== "protocol, version 1" ==> N["@synclith/server (npm)<br/>Node.js"]
  C <== "protocol, version 1" ==> P["synclith (PyPI)<br/>Python"]
  N --> D[("the same two tables")]
  P --> D
```

| Package            | Registry | Content                                                                 |
| ------------------ | -------- | ----------------------------------------------------------------------- |
| `synclith`         | npm      | The client: cache, comparison, notifications, tabs. Needs no framework. |
| `@synclith/vue`    | npm      | Composables for Vue 3                                                   |
| `@synclith/react`  | npm      | Hooks for React 18 and 19                                               |
| `@synclith/server` | npm      | The server for Node.js, for any framework                               |
| `synclith`         | PyPI     | The server for Python                                                   |

## Decisions

### The version table is the outbox

A server that commits a change and then publishes an event can crash in between. The usual remedy is a
transactional outbox: write the event into a table, let a relay publish it, delete it afterwards.

Synclith's notifications say only "the current version of X is now 7". They describe state, not
events, so version 8 makes version 7 irrelevant. A table with one row per dataset therefore _is_ the
outbox. Every server process compares it with what its connected clients were told last and sends the
difference.

This has several consequences:

- Notifications about uncommitted or rolled back changes are impossible. The process reads the table
  through its own connection and sees only what is committed.
- A crash loses nothing. After the restart, the table still says what is current.
- Several server processes need no message broker. A change committed by one is seen by all.
- The table never grows with the number of changes.

The price is a query per second and process while clients are connected. A commit in the same process
triggers the query immediately, so only changes made elsewhere wait up to a second. The query is an
index lookup of a few rows. [Benchmarks](benchmarks.md) shows what it costs.

We did not include a Redis transport. Polling the table is simpler, has been tested with several
processes, and is fast enough for reference data. If you need less delay between processes, PostgreSQL can [signal](server.md#signals-of-postgresql)
changes. These signals only say when to look. The table still says what is current, so losing one costs time and nothing else.
With anything else, call `sync.nudge()` from any signal you already have.

### Integers for versions, not hashes or timestamps

| Candidate            | Problem                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| Hash of the content  | Cannot be ordered. A late answer and a new one look equally valid. Requires loading the data to check it. |
| Time of modification | Clocks differ between servers. Two changes within one tick get the same value.                            |
| Database sequence    | Values are assigned before the commit, so a lower number can become visible after a higher one.           |
| Counter per dataset  | None of these. The row lock of the update makes counting order equal to commit order.                     |

The counter is accompanied by three things that tell whether two counters may be compared at all: see
[the version model](consistency.md#the-version-model).

### IndexedDB in the browser

| Storage          | Assessment                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Pinia, Vuex      | In memory. Gone after a reload. Right for reading, not for keeping. Synclith feeds them.                                        |
| `localStorage`   | Synchronous: reading and parsing blocks the page. About 5 MB. No transactions, so "write only if newer" is a race between tabs. |
| `sessionStorage` | Per tab. Does not survive closing it.                                                                                           |
| Cache API        | Made for responses. No conditional writes, no metadata, one entry per URL regardless of the user.                               |
| IndexedDB        | Asynchronous, large, structured. Transactions are serialized across tabs.                                                       |

The last point decides it. "Replace this entry only if mine is newer" has to be atomic among all tabs,
and only IndexedDB can do that. Metadata is stored apart from the data, so checking versions does not
deserialize anything.

If IndexedDB is unavailable, the client works from memory and says so in `client.status.storage`.

### One request for everything

`POST /sync` takes all versions and returns all changes. Checking and downloading in one step saves a
round trip exactly when it matters, during the first load and after a change. Datasets fail
individually: if one loader raises, the others are delivered.

The disadvantage is that the slowest dataset delays the answer. If one is much slower than the rest,
declare it with `preload: false`. It is then requested separately when it is needed.

### Whole datasets, not single rows

An update replaces the dataset. Row-level deltas would need a log of changes, a rule for when a client
is too far behind for it, and tombstones, all to save a few kilobytes: the largest dataset in our demo
is 1.9 kB compressed. For tens of thousands of rows, Synclith in its current form is the wrong tool.

### Loaders do not see the user

A loader receives the partition and the scope that were declared for the dataset, never the user. This
is inconvenient on purpose. Data that depends on something undeclared would get the same version for
different people, and the response cache could hand one person's data to another. This way the mistake
cannot be written.

### A WebSocket per tab

One tab could hold the connection for all others. That requires electing it, noticing when it freezes
or closes, and handing over without losing a message. Browsers throttle background tabs in ways that
make this fragile. An idle connection costs the server little (see
[Benchmarks](benchmarks.md#server)), and the expensive part, the download after a change, is shared.

### One client for all frameworks

Everything that can go wrong in a client is in the core: races between answers, tabs, storage, sessions. It exists once.
The core offers values that can be read and observed, and an integration connects them to the reactivity of its framework
in about 100 lines. What several datasets mean together, for example, is decided in the core as well, so `isReady` means the
same everywhere.

### One protocol, two servers

The server library exists twice, because it has to take part in the transactions of the application, and those are in
Python or in Node.js. What keeps the two from drifting apart is not discipline but a
[suite of tests](testing.md#conformance) that knows neither: it runs the same checks against both, and every client against
every server. Digests and tables are part of the [protocol](protocol.md), so both can also work on one database.

The library for Node.js has three layers: datasets and versions, the protocol in terms of plain values, and adapters for
`node:http`, `fetch` and `ws` of a few lines each. A framework only ever touches the last one.

### No dependencies

None of the npm packages has any. Vue, React, `ws` and `synclith` itself are peer dependencies of the packages that need
them. The Python core uses only the standard library. SQLAlchemy and Starlette are needed only by the modules named after
them.

The npm packages contain ES modules only. Every current bundler handles them, and Node.js 20.19 and later can `require()` them.

## Technology

| Choice               | Reason                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------- |
| TypeScript           | Dataset names and types are checked in the application's code.                               |
| Framework-free core  | Vue and React need about 100 lines each. Other frameworks can be added the same way.         |
| Python 3.11 or later | Required by the current releases of SQLAlchemy and Starlette.                                |
| Starlette            | Serves Starlette and FastAPI directly, and can be mounted in other ASGI applications.        |
| SQLAlchemy 2         | The most common way to reach PostgreSQL from Python. Sync and async engines work.            |
| WebSocket            | Reports changes at once, and many applications already have one. The channel is replaceable. |
