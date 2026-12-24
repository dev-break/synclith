# Testing

## What runs

| Suite                                | Tests | What it covers                                                                                |
| ------------------------------------ | ----- | --------------------------------------------------------------------------------------------- |
| Client, `packages/client/test`       | 196   | Engine, storage, tabs, channel, transport, and the real Python server                         |
| Vue, `packages/vue/test`             | 12    | Composables, rendering on a server, Pinia, Vuex                                               |
| React, `packages/react/test`         | 14    | Hooks, strict mode, hydration, hidden content, Redux, Zustand                                 |
| Python, `packages/server/tests`      | 320   | Protocol, transactions, tracking, notifications, HTTP, WebSocket, several processes           |
| Node.js, `packages/server-node/test` | 355   | The same, with Express, Fastify, Hono, `node:sqlite`, `better-sqlite3` and `pg`               |
| Conformance, `conformance/test`      | 279   | Every server against the protocol, every client with every server, a shared database          |
| Browser, `e2e`                       | 245   | Both demo applications, and the examples in all combinations, in Chromium, Firefox and WebKit |

How to run them is described in [CONTRIBUTING.md](../CONTRIBUTING.md#running-things).

## Conformance

Clients and servers in several languages stay compatible only if the same tests judge all of them. The
[conformance suite](../conformance/README.md) knows nothing about how an implementation is written:

|           | Python server     | Node.js server    |
| --------- | ----------------- | ----------------- |
| **Vue**   | 14 scenarios, e2e | 14 scenarios, e2e |
| **React** | 14 scenarios, e2e | 14 scenarios, e2e |

The scenarios are the same for each combination: signing in and out, changes, reloads without a server, outages, changed
permissions, another user, critical operations, failing loaders, polling, a new epoch. They read what is on the screen.

The servers are checked from the outside, message by message against the [schema](../protocol/protocol.schema.json). Then a
Python and a Node.js process share one database, change data at the same time, and replace each other while a client is
connected. The client must not notice, and must not download anything twice.

## Where to find a scenario

| Scenario                                | Test                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Concurrent requests                     | `client.test.ts` "shares one request between concurrent readers", `test_core.py` "share_one_loader_call" |
| Conflicting versions                    | `version.test.ts`, `storage.test.ts`                                                                     |
| Answers in the wrong order              | `version.test.ts` (property test), `client.test.ts` "notifications"                                      |
| Duplicate and late notifications        | `client.test.ts` "ignores duplicates and late notifications", `optimized.spec.ts`                        |
| Missed notifications                    | `client.test.ts` "recovery", `optimized.spec.ts` "changes made offline"                                  |
| Lost connection                         | `channel.test.ts`, `client.test.ts` "recovery", `optimized.spec.ts`                                      |
| Server crash and restart                | `integration.test.ts`, `test_processes.py`                                                               |
| Several tabs                            | `tabs.test.ts`, `optimized.spec.ts` "tabs"                                                               |
| User changes during a request           | `client.test.ts` "contexts", `regressions.test.ts`                                                       |
| Changed permissions                     | `test_hub.py`, `optimized.spec.ts` "users and permissions"                                               |
| Isolation of users                      | `client.test.ts`, `test_core.py`, `test_starlette.py`, `optimized.spec.ts`                               |
| Browser storage unavailable or full     | `storage.test.ts`, `optimized.spec.ts` "cache"                                                           |
| Rolled back transactions and savepoints | `test_sqlalchemy.py`                                                                                     |
| Critical operations with outdated data  | `test_sqlalchemy.py`, `test_starlette.py`, `stores.test.ts`, `optimized.spec.ts`, `baseline.spec.ts`     |
| Changes nobody has reported             | `test_audit.py`, `audit.test.ts`, `stores.test.ts`                                                       |
| Any client with any server              | `conformance/test/combinations.ts`, `examples.spec.ts`                                                   |
| Python and Node.js with one database    | `conformance/test/shared.test.ts`                                                                        |
| Signals between processes               | `test_listen.py`, `listen.test.ts`, `conformance/test/shared.test.ts`                                    |
| Everything at once, at random           | `chaos.test.ts`                                                                                          |

`chaos.test.ts` deserves a word. It generates sequences of changes, outages, dropped connections, delayed answers and
replayed notifications for two tabs sharing storage. After each sequence it checks that no tab ever went back to an
older version, and that all of them end up with the latest one.

## Results

Every change is tested by the GitHub workflow on Ubuntu, with Node.js 22, 24 and 26, Python 3.11 to 3.14, PostgreSQL 17, and
React 18.0 and 19. Last complete run by hand on 2026-12-24, on macOS with an Apple M1 Pro:

| Suite                                                    | Result                        |
| -------------------------------------------------------- | ----------------------------- |
| Client, Vue and React, Node.js 24.21                     | 196, 12, 14 passed            |
| Node.js server, SQLite and PostgreSQL 17                 | 355 passed                    |
| Python server, Python 3.13, SQLite and PostgreSQL 17     | 318 passed, 2 skipped¹        |
| Conformance, SQLite and PostgreSQL 17                    | 279 passed                    |
| Browser, Chromium 161, Firefox 162, WebKit 27.2          | 99, 73, 73 passed             |
| Accessibility (axe), all pages of both demo applications | no violations                 |
| Docker images behind Traefik with TLS and HTTP/2         | checked by hand on 2026-12-23 |

¹ Two tests do not apply to SQLite: triggers, and creating tables at the same moment.

## What testing found

Some defects that appeared on the way and now have tests:

- On Python 3.11, `asyncio.wait_for()` can swallow a cancellation. Closing a connection would have waited forever.
- Rolling back a savepoint discarded the version of changes made before it, so clients kept outdated data.
- A listener that signs the user out while an answer is processed left data of that user in memory.
- A confirmation stored while the computer's clock was ahead disabled freshness checks.

The last three were found by an independent review, not by the tests that existed then.

## Not covered

- Safari itself. What is tested is its engine, WebKit, in the build that comes with Playwright.
- Mobile browsers and how they suspend pages.
- Long-running operation over days.
- More than two server processes.
