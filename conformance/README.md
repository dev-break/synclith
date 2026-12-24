# Conformance

Every client of Synclith works with every server. This is where it is proven, not just intended.

| Suite                      | What it checks                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `test/server.ts`           | What a server has to do, from the outside: HTTP, WebSocket, versions, permissions, limits       |
| `test/combinations.ts`     | The same application in Vue and in React, each with the servers in Python and Node.js           |
| `test/shared.test.ts`      | Servers in different languages that share one database: SQLite, PostgreSQL, and with signals    |
| `test/schema.test.ts`      | The [schema](../protocol/protocol.schema.json) and the vectors describe the same protocol       |
| `e2e/examples.spec.ts`     | The [examples](../examples/README.md) in Chromium, Firefox and WebKit, in all four combinations |
| Unit tests of each package | The [vectors](../protocol) for versions, digests and messages                                   |

```bash
npm run build:packages && npm run test:conformance
```

The servers in Python need the virtual environment from [CONTRIBUTING.md](../CONTRIBUTING.md#setup). PostgreSQL is included
if `SYNCLITH_TEST_POSTGRES_URL` points to a disposable database.

## Adding a client

Integrations for a framework live in `test/apps`. Write a function that shows the lines of `screen.ts` with your framework,
and add it to `CLIENTS` in `test/combinations.ts`. All scenarios then run with every server.

## Adding a server

The tests know servers only by what they do. They need an application with known data, the _reference application_. Write it
with your library, put it into `servers/<name>`, and add a line to `SERVERS` in `test/servers.ts` and one file for each
suite.

It is started with `DATABASE_URL` (`sqlite:///…` or `postgresql://…`), which may already contain data of another reference
application, and offers the endpoints of the [protocol](../docs/protocol.md) at `/ref`. The secret is `conformance`. Data
and versions are read again every 50 ms, a message is sent at least every 250 ms, and a client has 0.5 seconds to say hello.
With `SIGNALS=1`, versions are read once a minute, and servers tell each other about changes as described in the
[protocol](../docs/protocol.md#version-store).

Users are identified by `Authorization: Bearer <name>`, by the token of the hello message, or by the cookie `user`. The user
`banned` makes the application's own code refuse with status 403. The identity is `<organization>:<name>`.

| User    | Organization | Role      | Grants          |
| ------- | ------------ | --------- | --------------- |
| `alice` | `acme`       | `manager` | `write`, `read` |
| `bob`   | `acme`       | `clerk`   | `read`          |
| `eve`   | `globex`     | `clerk`   | `read`, `write` |

| Dataset       | Partition    | Scope                                                          | Access      | Data                                                |
| ------------- | ------------ | -------------------------------------------------------------- | ----------- | --------------------------------------------------- |
| `countries`   |              |                                                                | everyone    | `["KZ", "DE"]`                                      |
| `departments` | organization |                                                                | everyone    | `["Finance"]` in `acme`, `["Research"]` in `globex` |
| `limits`      |              | role                                                           | not `guest` | `{"role": <scope>, "limit": 100}`                   |
| `payroll`     |              |                                                                | `manager`   | `["secret salary"]`, with `schema` 3                |
| `labels`      | organization | `{"язык": "қазақша", "права": <grants>, "n": [1, null, true]}` | everyone    | `{"text": "Затраты", "grants": [<sorted>]}`         |
| `currencies`  |              |                                                                | everyone    | `["KZT"]`, only while it is offered                 |

`POST` requests control it. They are answered with `204`:

| Path                  | Body                                      | Effect                                                                          |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------- |
| `/control/reset`      | `{}`                                      | Restores all data and users, and counts everything as changed                   |
| `/control/change`     | `{"dataset", "value", "org"?, "commit"?}` | Changes data and version in one transaction, rolled back if `commit` is `false` |
| `/control/user`       | `{"name", "role"?, "grants"?, "active"?}` | Changes a user and announces it. `"active": false` ends the session.            |
| `/control/fail`       | `{"dataset", "failing"}`                  | Makes the loader fail                                                           |
| `/control/hold`       | `{"dataset", "held"}`                     | Makes the loader keep what it has read until it is released                     |
| `/control/touch`      | `{"datasets"}`                            | Counts several datasets as changed in one transaction, in the order given       |
| `/control/rotate`     | `{}`                                      | Begins a new epoch                                                              |
| `/control/currencies` | `{"offered"}`                             | Registers or withdraws the dataset                                              |

`POST /orders` with `{"versions", "datasets"}` is a critical operation of the signed-in user. It answers `200`, or `409` with
the outdated datasets. `GET /stats` returns the counters of the library, the number of `connections`, and how many loaders are
`waiting` to be released. `ALLOWED_ORIGINS` is a JSON list of origins, or missing.
