# Testing

## What runs

| Suite                           | Tests | What it covers                                                                          |
| ------------------------------- | ----- | --------------------------------------------------------------------------------------- |
| Client, `packages/client/test`  | 168   | Engine, storage, tabs, channel, transport, Vue, Pinia, Vuex, and the real Python server |
| Server, `packages/server/tests` | 192   | Protocol, transactions, tracking, notifications, HTTP, WebSocket, several processes     |
| Browser, `e2e`                  | 67    | Both applications as production builds in Chromium                                      |

How to run them is described in [CONTRIBUTING.md](../CONTRIBUTING.md#running-things).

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
| Critical operations with outdated data  | `test_sqlalchemy.py`, `test_starlette.py`, `optimized.spec.ts`, `baseline.spec.ts`                       |
| Everything at once, at random           | `chaos.test.ts`                                                                                          |

`chaos.test.ts` deserves a word. It generates sequences of changes, outages, dropped connections, delayed answers and
replayed notifications for two tabs sharing storage. After each sequence it checks that no tab ever went back to an
older version, and that all of them end up with the latest one.

## Results

Last complete run on 2026-12-23, on macOS with an Apple M1 Pro:

| Suite                                               | Result                  |
| --------------------------------------------------- | ----------------------- |
| Client, Node.js 24.21                               | 168 passed              |
| Server, Python 3.13, SQLite and PostgreSQL 17       | 191 passed, 1 skipped¹  |
| Server, Python 3.11 in Docker, SQLite               | 136 passed, 32 skipped² |
| Server, Python 3.14 in Docker, SQLite               | 136 passed, 32 skipped² |
| Browser, Chromium 161                               | 67 passed               |
| Accessibility (axe), all pages of both applications | no violations           |
| Docker images behind Traefik with TLS and HTTP/2    | checked by hand         |

¹ The trigger test does not apply to SQLite. ² Tests that need PostgreSQL are skipped, and the examples of the documentation are not collected.

The GitHub workflow has been written and its commands have been run locally. It has not run on GitHub yet.

## What testing found

Some defects that appeared on the way and now have tests:

- On Python 3.11, `asyncio.wait_for()` can swallow a cancellation. Closing a connection would have waited forever.
- Rolling back a savepoint discarded the version of changes made before it, so clients kept outdated data.
- A listener that signs the user out while an answer is processed left data of that user in memory.
- A confirmation stored while the computer's clock was ahead disabled freshness checks.

The last three were found by an independent review, not by the tests that existed then.

## Not covered

- Firefox and Safari. Only Chromium is tested automatically.
- Mobile browsers and how they suspend pages.
- Long-running operation over days.
- More than two server processes.
