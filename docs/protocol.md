# Protocol

Version 1. Everything is JSON. Paths are relative to where the server library is mounted, for example
`/api/synclith`. Both libraries are tested against the same [test vectors](../protocol/version-vectors.json)
and against each other.

## Versions

```
k3v9x2ab.1.7f3a2c19d04be581.42
└──┬───┘ │ └──────┬───────┘ └┬ revision
 epoch   │      scope
       schema
```

| Part       | Format                   | Meaning                                                                                                |
| ---------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `epoch`    | `[a-z0-9]{1,32}`         | Identifies the version store. Random. Changes if the store is recreated or `rotate_epoch()` is called. |
| `schema`   | integer                  | Structure of the data, declared by the application.                                                    |
| `scope`    | `[a-f0-9]{1,64}`         | Digest of partition and scope. `0` if the dataset is the same for everyone.                            |
| `revision` | integer, up to 15 digits | Grows with every committed change.                                                                     |

Two versions with the same epoch, schema and scope can be ordered by revision. All others are
_incomparable_: neither is newer.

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
| `changed`     | Another version is current.                                     | Replaces its copy, subject to the [rules](consistency.md#which-answer-wins). |
| `ahead`       | The client knows a newer revision than this server.             | Keeps its copy, unconfirmed, and reports it.                                 |
| `unavailable` | Unknown, withdrawn or forbidden. The server does not say which. | Deletes its copy.                                                            |
| `failed`      | Loading failed on the server. Other datasets are not affected.  | Keeps its copy and tries again.                                              |

Every requested dataset appears in exactly one group.

`context` has to belong to the authenticated user. Otherwise the server answers `409` with the code
`context_mismatch` and no data. This protects a tab that still belongs to somebody who has signed out in
another tab.

## `GET /manifest`

The context key and all versions available to the user.

```json
{ "protocol": 1, "context": "0134fac1…", "versions": { "countries": "k3v9x2ab.1.0.7" } }
```

## `GET /datasets/{name}`

One dataset as plain JSON with its version as `ETag`. A matching `If-None-Match` yields `304`. The client library does
not use this endpoint. It is there for scripts, tests and other services.

## `WebSocket /events`

The client speaks once, right after connecting:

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

## Refusing a business operation

`require_current()` raises `StaleReferenceError`. The handler turns it into `409`, which
`client.resolveStale()` understands:

```json
{
  "error": {
    "code": "stale_reference",
    "message": "Reference data is out of date: tax-rates",
    "datasets": { "tax-rates": "k3v9x2ab.1.0.43" }
  }
}
```
