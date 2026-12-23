# Client guide

- [Options](#options)
- [Dataset options](#dataset-options)
- [States](#states)
- [Methods](#methods)
- [Vue](#vue)
- [Pinia and Vuex](#pinia-and-vuex)
- [Authentication](#authentication)
- [Using a WebSocket you already have](#using-a-websocket-you-already-have)
- [Showing the state of synchronization](#showing-the-state-of-synchronization)
- [Monitoring](#monitoring)
- [Browser support](#browser-support)

## Options

```ts
createSynclith<ReferenceData>({ baseUrl: '/api/synclith', datasets: { countries: {} } });
```

| Option                       | Default                         | Meaning                                                                            |
| ---------------------------- | ------------------------------- | ---------------------------------------------------------------------------------- |
| `datasets`                   | required                        | Every dataset the application uses, see [below](#dataset-options)                  |
| `baseUrl`                    | required¹                       | Where the server library is mounted                                                |
| `namespace`                  | `default`                       | Separates several applications on one origin                                       |
| `headers`                    |                                 | Callback returning extra headers, called for every request                         |
| `fetch`, `credentials`       | browser defaults                | Passed on to `fetch`                                                               |
| `timeoutMs`                  | 15 000                          | Time limit for a request                                                           |
| `channel`                    | WebSocket at `<baseUrl>/events` | Options for it, `externalChannel().channel`, your own, or `false` for polling only |
| `storage`                    | `indexeddb`                     | `memory`, or your own `CacheStorage`                                               |
| `tabs`                       | `true`                          | Cooperate with other tabs                                                          |
| `revalidateIntervalMs`       | 5 minutes                       | Checks while notifications are flowing                                             |
| `fallbackIntervalMs`         | 30 seconds                      | Checks without a connection                                                        |
| `confirmationTtlMs`          | 60 seconds                      | How long a confirmation counts without a connection                                |
| `revalidateOnVisibleAfterMs` | 1 minute                        | Check when the user returns after this time                                        |
| `notificationDelayMs`        | 50                              | Notifications within this time share a request                                     |
| `notificationJitterMs`       | 0                               | Random extra delay. Set it to about 1000 if thousands of users are connected.      |
| `retentionMs`                | 30 days                         | Unused contexts are deleted after this time                                        |
| `tabLockTimeoutMs`           | 5000                            | How long to wait for another tab                                                   |
| `transport`                  | HTTP                            | Replaces `baseUrl`, `headers`, `fetch`, `credentials` and `timeoutMs`              |

¹ Unless `transport` is given.

## Dataset options

| Option     | Default       | Meaning                                                                                                                                                                                                      |
| ---------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `policy`   | `cache-first` | `cache-first` shows the cached copy and verifies it in the background. `verify-first` withholds it until the server has confirmed it, as soon as a newer version is known, and when confirmation has lapsed. |
| `preload`  | `true`        | Load on activation. Otherwise on first use.                                                                                                                                                                  |
| `persist`  | `true`        | Keep a copy in browser storage. Turn it off for confidential data.                                                                                                                                           |
| `schema`   |               | Structure this build understands. Data with another structure is not shown.                                                                                                                                  |
| `validate` |               | Returns `false` for data that must not be used. Called for cached and received data.                                                                                                                         |

Use `verify-first` sparingly. The interface has to wait for the server then, which is what Synclith is meant
to avoid. For most critical decisions, a check on the server is enough and better.

**Changing the structure of a dataset.** Increase `schema` on both sides and deploy the server first. Pages
that are still open keep what they have and report `schema_mismatch`. That is a good moment to suggest a
reload.

## States

`client.get(name)` returns an object that is replaced on every change:

| Property                   | Meaning                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `data`                     | The data, `undefined` unless `status` is `ready`. Shared by all readers, so do not modify it. |
| `status`                   | `idle`, `loading`, `ready`, `unavailable`, `error`                                            |
| `freshness`                | `none`, `unconfirmed`, `confirmed`, `stale` (a newer version is known)                        |
| `refreshing`               | A request for it is on its way                                                                |
| `error`                    | The last problem. With `status: 'ready'`, refreshing failed and the data is still there.      |
| `version`                  | Version of the data                                                                           |
| `latestVersion`            | Newest version the server is known to have                                                    |
| `source`                   | `cache`, `network`, or `tab`                                                                  |
| `updatedAt`, `confirmedAt` | Timestamps in milliseconds                                                                    |

## Methods

| Method                      | Purpose                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `activate(context)`         | Start for a user. Resolves when the cache has been read.                                               |
| `deactivate({ purge })`     | Stop. State is cleared before it returns. `purge` also deletes stored data, and rejects if that fails. |
| `ready(names?)`             | Resolves when datasets are usable, by default all preloaded ones                                       |
| `load(name)`                | Resolves with the data as soon as the policy allows                                                    |
| `get(name)`                 | Current state, synchronously                                                                           |
| `subscribe(name, listener)` | Calls `listener` on every change, returns a function that ends it                                      |
| `check(names?)`             | Compare versions now, download what is outdated                                                        |
| `reload(names?)`            | Download regardless of versions                                                                        |
| `clearCache()`              | Delete the current user's copies and download them again                                               |
| `versions(names)`           | Versions to send with a critical operation                                                             |
| `resolveStale(body)`        | Refresh what a rejected operation depended on. `null` if the body is another error.                    |
| `status`, `onStatus()`      | Overall state                                                                                          |
| `onEvent()`, `metrics()`    | [Monitoring](#monitoring)                                                                              |
| `destroy()`                 | Release everything                                                                                     |

Rejections are instances of `SynclithError` with a `code`: `network`, `timeout`, `protocol`, `unauthorized`,
`context_mismatch`, `load_failed`, `unavailable`, `server_behind`, `schema_mismatch`, `invalid_data`, `storage`,
`deactivated`.

## Vue

```ts
export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
```

The composables belong to the client, so names and types are known, and no plugin is needed. They work
in components, stores and router guards. In a component, subscriptions end when it is unmounted.

```ts
const { data, isReady, freshness, refreshing, error, check, reload } = useDataset('countries');
```

A fallback is used while there is no data, so `data` is never `undefined`:

```ts
const { data: rates } = useDataset('tax-rates', []);
```

Several datasets at once, and the overall state:

```ts
const { isReady, error, states } = useDatasets(['countries', 'tax-rates']);
const status = useSyncStatus(); // status.value.connection, .confirmed, .syncing …
```

Each property is computed separately. A component that reads only `data` is not rendered again when
`refreshing` changes.

A router guard that waits for reference data:

```ts
router.beforeEach(async (to) => {
  if (to.meta.requiresReference) await reference.ready();
});
```

## Pinia and Vuex

**New Pinia stores** can use the composables directly:

```ts
export const useReferenceStore = defineStore('reference', () => {
  const { data: countries } = useDataset('countries', []);
  const byCode = computed(() => new Map(countries.value.map((c) => [c.code, c])));
  return { countries, byCode };
});
```

**Existing stores** stay as they are. `bindDatasets` replaces only the code that fills them, so no component
has to change:

```ts
import { bindDatasets } from 'synclith';

bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []), // Vuex
  'tax-rates': (data) => (useTaxStore().rates = data ?? []), // Pinia
});
```

Each function also runs with `undefined` on sign-out. That keeps stores from holding data of a previous user.

## Authentication

**Cookies** need no configuration on the same origin. For another origin set `credentials: 'include'`, and
`allowed_origins` on the server.

**Tokens** are passed as callbacks, so that they can be renewed:

```ts
createSynclith<ReferenceData>({
  baseUrl: 'https://api.example.com/synclith',
  headers: () => ({ Authorization: `Bearer ${auth.accessToken}` }),
  channel: { token: () => auth.accessToken },
  datasets: { countries: {} },
});
```

Browsers cannot set headers on WebSockets. The token is therefore sent in the first message, and the server
receives it in `authenticate_socket`.

## Using a WebSocket you already have

```ts
import { createSynclith, externalChannel } from 'synclith';

const notifications = externalChannel();
const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  channel: notifications.channel,
  datasets: { countries: {} },
});

socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  if (message.synclith) notifications.push(message.synclith);
});
socket.addEventListener('close', () => notifications.down());
```

The [server guide](server.md#using-a-websocket-you-already-have) shows the other half. Reconnecting stays the
task of your code. After it, the server sends `ready` and the client catches up.

## Showing the state of synchronization

```ts
const status = useSyncStatus();
const label = computed(() => {
  if (status.value.suspended) return 'Signed out';
  if (status.value.syncing) return 'Updating';
  if (status.value.confirmed) return 'Up to date';
  return 'Not verified';
});
```

`status.value.connection` is `connected`, `connecting`, `waiting` (lost, will be retried), `refused` or `off`.
`status.value.storage` is `memory` if nothing can be kept across page loads.

## Monitoring

`client.metrics()` returns counters since the client was created:

| Counter                                         | Meaning                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `requests`, `failedRequests`, `checkedDatasets` | Requests and the versions they compared                                     |
| `cacheHits`, `cacheMisses`, `cacheHitRate`      | Datasets found in storage when first needed, not found, and the share found |
| `initialLoads`, `updates`                       | Datasets downloaded for the first time, and replaced                        |
| `adoptedFromTabs`                               | Datasets taken over instead of downloaded                                   |
| `notifications`, `redundantNotifications`       | Received, and those that required nothing                                   |
| `missedUpdates`                                 | Changes found by comparing versions that no notification had announced      |
| `reconnects`, `discardedResponses`, `errors`    |                                                                             |
| `lastHydrationMs`, `lastReadyMs`, `lastSyncMs`  | Durations                                                                   |

`client.onEvent()` reports everything as it happens. Forward what you need:

```ts
reference.onEvent((event) => {
  if (event.type === 'ready') analytics.timing('reference_ready', event.durationMs);
  if (event.type === 'updated' && event.missed) analytics.count('reference_missed_update');
  if (event.type === 'error') Sentry.captureException(event.error);
});
```

Events contain names, versions and durations, never data. The type `SynclithEvent` describes all of them.

A `missedUpdates` count that keeps growing while users are connected means that notifications do not get
through. The usual cause is a proxy that does not pass WebSockets on.

## Browser support

Chrome and Edge 116, Firefox 124, Safari 17.4 or later. The limit is `AbortSignal.any()`; add a polyfill if you
need older versions. Web Locks, BroadcastChannel and IndexedDB are optional at runtime.
