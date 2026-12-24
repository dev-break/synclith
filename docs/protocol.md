# Protocol

Version 1. Everything is JSON in UTF-8. Paths are relative to where the server library is mounted, for example
`/api/synclith`.

This page is the common ground of all clients and servers. Any client works with any server, and servers in different
languages can stand behind the same address. What is written here is also available for programs:

- [`protocol.schema.json`](../protocol/protocol.schema.json) describes every message as a JSON Schema.
- [`version-vectors.json`](../protocol/version-vectors.json), [`digest-vectors.json`](../protocol/digest-vectors.json) and
  [`message-vectors.json`](../protocol/message-vectors.json) are examples with the expected results.
- The [conformance suite](../conformance/README.md) runs against every implementation, and against yours if you write one.

## Versions

```
k3v9x2ab.1.7f3a2c19d04be581.42
└──┬───┘ │ └──────┬───────┘ └┬ revision
 epoch   │      scope
       schema
```

| Part       | Format                   | Meaning                                                                                              |
| ---------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `epoch`    | `[a-z0-9]{1,32}`         | Identifies the version store. Random. Changes if the store is recreated or a new epoch is requested. |
| `schema`   | integer, up to 9 digits  | Structure of the data, declared by the application.                                                  |
| `scope`    | `[a-f0-9]{1,64}`         | Digest of partition and scope. `0` if the dataset is the same for everyone.                          |
| `revision` | integer, up to 15 digits | Grows with every committed change.                                                                   |

Two versions with the same epoch, schema and scope can be ordered by revision. All others are
_incomparable_: neither is newer. Text in another format is no version at all.

## `POST /sync`

The client sends the versions it has. `null` means it has no copy.

```json
{
  "protocol": 1,
  "context": "0134fac1da551cea3994e3b18acf1566",
  "known": {
    "countries": "k3v9x2ab.1.0.7",
    "tax-rates": "k3v9x2ab.1.0.41",
    "departments": null
  }
}
```

`"data": false` asks for a comparison without data. The body may have up to 64 kB and 500 datasets.

```json
{
  "protocol": 1,
  "current": ["countries"],
  "changed": {
    "tax-rates": { "version": "k3v9x2ab.1.0.42", "data": [] },
    "departments": { "version": "k3v9x2ab.1.9c1f0a7be2d34455.3", "data": [] }
  },
  "ahead": [],
  "unavailable": [],
  "failed": []
}
```

| Group         | Meaning                                                         | What the client does                                                         |
| ------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `current`     | The copy is up to date.                                         | Marks it as confirmed.                                                       |
| `changed`     | Another version is current, or the client has none.             | Replaces its copy, subject to the [rules](consistency.md#which-answer-wins). |
| `ahead`       | The client knows a newer revision than this server.             | Keeps its copy, unconfirmed, and reports it.                                 |
| `unavailable` | Unknown, withdrawn or forbidden. The server does not say which. | Deletes its copy.                                                            |
| `failed`      | Loading failed on the server. Other datasets are not affected.  | Keeps its copy and tries again.                                              |

Every requested dataset appears in exactly one group.

`context` has to belong to the authenticated user. Otherwise the server answers `409` with the code
`context_mismatch` and no data. This protects a tab that still belongs to somebody who has signed out in
another tab.

The server reads the version before it loads the data, never the other way round. [Why](consistency.md#server-data-and-version)

## `GET /manifest`

The context key and all versions available to the user.

```json
{ "protocol": 1, "context": "0134fac1…", "versions": { "countries": "k3v9x2ab.1.0.7" } }
```

## `GET /datasets/{name}`

One dataset as plain JSON with its version as `ETag`. A matching `If-None-Match` yields `304`. The client library does
not use this endpoint. It is there for scripts, tests and other services.

## `WebSocket /events`

The client speaks once, within 10 seconds after connecting:

```json
{ "type": "hello", "protocol": 1, "context": "0134fac1…", "token": "optional" }
```

The server answers with every version visible to the user, and then only reports differences:

```json
{
  "type": "ready",
  "protocol": 1,
  "heartbeat": 20,
  "versions": { "countries": "…7", "tax-rates": "…42" }
}
```

```json
{ "type": "changed", "versions": { "tax-rates": "k3v9x2ab.1.0.43" } }
```

```json
{ "type": "manifest", "protocol": 1, "heartbeat": 20, "versions": {} }
```

```json
{ "type": "ping" }
```

- `manifest` replaces what the client knew. It is sent when permissions or the set of datasets change. A
  dataset that is missing from `ready` or `manifest` is no longer available.
- `ping` arrives when nothing else has been sent for `heartbeat` seconds. Browsers do not expose
  WebSocket pings, so this is how the client notices a dead connection.
- Messages never contain data, and never mention datasets the user may not see.
- Only committed changes are announced. The server registers the connection first and reads the versions second, so
  nothing gets lost in between. A client may be told less often than data changes, but always the latest version.

| Close code | Reason                              | Client                                                                    |
| ---------- | ----------------------------------- | ------------------------------------------------------------------------- |
| `4400`     | Malformed hello or other protocol   | Polls. Reconnects after a successful poll, a minute later at the earliest |
| `4401`     | Not signed in, or session has ended | Confirms with `/sync`, then stops                                         |
| `4403`     | Origin not allowed                  | Polls. Reconnects after a successful poll, a minute later at the earliest |
| `4409`     | Context belongs to somebody else    | Confirms with `/sync`, then clears everything                             |
| other      | Connection lost                     | Reconnects with backoff                                                   |

## Errors

```json
{ "error": { "code": "unauthenticated", "message": "Sign in first." } }
```

| Status | Code                                  |
| ------ | ------------------------------------- |
| 400    | `bad_request`, `unsupported_protocol` |
| 401    | `unauthenticated`                     |
| 404    | `unavailable`                         |
| 409    | `context_mismatch`                    |
| 413    | `payload_too_large`                   |

Clients go by the status and the code. The message is for people. An address or a method that does not exist is answered
with `404` or `405`, and an unexpected problem with `500`. The body does not matter then, and clients try again later.

## Caching

Answers to `/sync` and `/manifest` are sent with `Cache-Control: no-store`, errors as well. A dataset has
`Cache-Control: private, no-cache` and `Vary: Cookie, Authorization`.

## Refusing a business operation

An operation that relied on outdated data is answered with `409`. `client.resolveStale()` understands the body:

```json
{
  "error": {
    "code": "stale_reference",
    "message": "Reference data is out of date: tax-rates",
    "datasets": { "tax-rates": "k3v9x2ab.1.0.43" }
  }
}
```

`null` instead of a version means that the user has lost access to the dataset.

## Digests

Clients treat context keys and scopes as opaque. Only servers that share a version store have to calculate them the
same way:

```
HMAC-SHA256(secret, json)

context key:  ["context", identity]                 the first 32 hexadecimal digits
scope:        ["scope", dataset, partition, scope]  the first 16 hexadecimal digits
```

The JSON has no whitespace, object keys are text and sorted by code point, and everything outside of printable ASCII is escaped as
`\uXXXX` with lowercase digits. Sets become sorted lists. A missing partition or scope is `null`. If both are missing, the
scope is `0` without any calculation. Use text, whole numbers and booleans in scopes: languages write other numbers
differently.

## Version store

Servers that share a database agree on two tables, `synclith_versions` and `synclith_meta`:

| Table and columns                    | Content                                 |
| ------------------------------------ | --------------------------------------- |
| `versions`: `partition`, `dataset`   | Primary key                             |
| `versions`: `revision`, `changed_at` | Counter, and when it was increased last |
| `meta`: `key`, `value`               | The epoch, under the key `epoch`        |

| `partition` | Counts                                                       |
| ----------- | ------------------------------------------------------------ |
| `*`         | changes that concern all partitions, or an undivided dataset |
| `=42`       | changes in the partition `42`                                |
| `@7:ada`    | changes in the permissions of the identity `7:ada`           |

The revision of a dataset is the sum of its `*` row and the row of its partition. Rows are increased by the transaction
that changes the data, and locked in the order of partition and dataset, sorted by code point.

With PostgreSQL, the same transaction may run `NOTIFY` on the channel `synclith_versions`, the name of the table without its schema.
The message is empty. Servers that `LISTEN` read the table at once instead of with their next poll. Nobody may rely on it: signals
get lost with a connection, and other servers may not send any.

## Changes to the protocol

Receivers ignore properties they do not know, so adding one is compatible. Anything else takes a new number for
`protocol`, and a new major version of all packages.
