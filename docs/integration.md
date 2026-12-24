# Adopting Synclith gradually

A plan for an application like the one in the [problem analysis](problem.md): Vue with Pinia or Vuex, a Python backend, 10 to
15 datasets loaded after sign-in, perhaps an existing WebSocket. Every step can go live on its own and be
undone on its own. Old and new loading work side by side for as long as you want.

The steps are the same with React, and with a backend in [Node.js](server-node.md). There, triggers take the place of `track()`.

## Before you start

Find out what you have. The answers decide how much work the rest is.

| Question                                                  | Why it matters                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Which requests are made, when, and how long do they take? | This is your baseline. [Measure it](benchmarks.md#measuring-your-own-system) before changing anything. |
| Who writes to the tables of each dataset?                 | Decides between `track()`, `bump()` and triggers                                                       |
| Does the content depend on user, role or organization?    | Decides about `partition`, `scope` and `access`                                                        |
| Which database and which kind of sessions?                | PostgreSQL and SQLite are supported                                                                    |
| Which operations must not use outdated data?              | Candidates for `require_current()`                                                                     |
| Does the proxy pass WebSockets on?                        | Without it, everything works with polling                                                              |

## Step 1: Versions on the server

Install the library, create the two tables, and register one dataset that is simple and used everywhere, such as
countries. Its loader calls the function that serves the existing endpoint. Activate `track()` for its table.

- **Risk:** very low. Nothing uses it yet. Each change of the table causes one more small write.
- **Check:** `GET /manifest` shows a version that increases after a change.
  To find writers you have forgotten, call an [audit](server.md#finding-changes-nobody-has-reported) in a test. Regular audits help as soon as clients are
  connected.
- **Undo:** remove the registration.

## Step 2: One dataset in the frontend

Create the client, call `activate()` and `deactivate()` where you handle sign-in and sign-out, and let `bindDatasets`
fill the state that components already use:

```ts
bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []),
});
```

Then remove the old request for this dataset. No component changes.

- **Risk:** low, limited to one dataset.
- **Check:** after a reload, the network tab shows one request to `/sync` and none for countries.
- **Undo:** restore the old request, remove the line.

## Step 3: The rest, one after the other

Each dataset takes a registration on the server and a line in the client. Start with those that are the same for
everyone. Take your time with those that depend on permissions, and write down for each what its content depends on.

- **Risk:** medium for datasets with permissions. A scope that is declared incompletely means that somebody keeps
  seeing an outdated selection. It cannot mean that they get someone else's data, because loaders do not know the user.
- **Check:** sign in with two different roles in the same browser and compare.

## Step 4: Notifications

If you use the built-in WebSocket, there is nothing to do except letting the proxy pass it on. To reuse your own
connection, see the [client](client.md#using-a-websocket-you-already-have) and [server](server.md#using-a-websocket-you-already-have) guides.

- **Risk:** low. If notifications fail, the client keeps polling.
- **Check:** change an entry and watch another browser.

## Step 5: Critical operations

Add `versions` to the requests in question and `require_current()` to their transactions. Do it operation by
operation. Have the server only log at first, by catching `StaleReferenceError`, to learn how often it happens.

- **Risk:** medium, since operations are rejected that used to pass. That is the purpose, but users need to understand
  what they see. The demo application shows one way to explain it.

## Step 6: Clean up

Remove the old endpoints once your logs show that nobody calls them. New code can use `useDataset()` directly
instead of going through a store. There is no need to rewrite what works.

## Effort

An estimate for one developer who knows the application, for 15 datasets. It is based on the size of the
integration in our demo, not on experience with your system.

| Step                      | Effort        | Depends mostly on                                    |
| ------------------------- | ------------- | ---------------------------------------------------- |
| Preparation and baseline  | 1 to 2 days   | how well the current behavior is known               |
| 1. Versions on the server | 1 day         | how migrations and deployments work                  |
| 2. First dataset          | 1 day         | where sign-in and sign-out are handled               |
| 3. Remaining datasets     | 2 to 5 days   | datasets that depend on permissions, foreign writers |
| 4. Notifications          | 0.5 to 2 days | proxy, or integration into an existing connection    |
| 5. Critical operations    | 1 day each    | how rejections are presented                         |
| 6. Clean-up               | 1 day         |                                                      |

In the demo, the server side is [one file](../apps/optimized/server/main.py) of about 130 lines for 15 datasets, and the
client side is [one file](../apps/optimized/web/src/reference.ts) of 30 lines.

## Microservices

If reference data belongs to several services, there are two ways:

- **One service serves all of it.** It has access to the tables, and triggers notice changes by the others. The
  browser needs one client.
- **Each service serves its own.** Each has its own Synclith instance and version table. The browser creates one
  client per service, with different `namespace` values.

The first is simpler if the services share a database, the second if they do not.

## Questions about the existing system

Before starting, clarify these points:

1. Database and access layer. With anything other than PostgreSQL or SQLite, a
   [version store](../packages/server/src/synclith/store.py) has to be written. Four methods are required, the others are optional.
2. The version of the framework. Vue 3.3 and React 18 or later can use the integrations. Others can use the client with
   `bindDatasets`.
3. The existing WebSocket: its server, its message format, and how it authenticates.
4. How users authenticate, and what permissions depend on.
5. All writers to reference tables, including scripts and administrators.
6. Number of concurrent users, for sizing connections.
7. Which operations count as critical.
