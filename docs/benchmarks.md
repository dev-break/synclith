# Benchmarks

All numbers come from the demo applications in this repository. **They say nothing about your system.** How long
loading takes there depends on its queries, its network and its infrastructure. [Measure your own system](#measuring-your-own-system) before you expect a certain improvement.

## Results

<!-- results:start -->

Measured on 2026-12-23 with 20 repetitions per case: Apple M1 Pro, 16 GB, darwin 27.2.0, Node.js v24.21.0, Chromium 161.0.8219.4, Python 3.13.0. Times are median / p95 in milliseconds.

### Loading over HTTP/2

**No added latency**

| Situation          | Baseline ready | Synclith ready | Synclith verified | Requests | Transferred, kB |
| ------------------ | -------------: | -------------: | ----------------: | -------: | --------------: |
| Empty cache        |        61 / 65 |        54 / 60 |           54 / 60 |   15 → 1 |      16.0 → 9.6 |
| Everything current |        60 / 63 |        42 / 53 |           48 / 53 |   15 → 1 |      16.0 → 0.6 |
| 3 of 15 changed    |        46 / 48 |        28 / 41 |           38 / 41 |   15 → 1 |      16.0 → 1.0 |
| Signing in again   |        57 / 61 |        37 / 39 |           37 / 41 |   15 → 1 |      16.0 → 0.6 |

**Office, 40 ms, 50 Mbit/s**

| Situation          | Baseline ready | Synclith ready | Synclith verified | Requests | Transferred, kB |
| ------------------ | -------------: | -------------: | ----------------: | -------: | --------------: |
| Empty cache        |      166 / 176 |      168 / 177 |         168 / 177 |   15 → 1 |      16.0 → 9.6 |
| Everything current |      164 / 174 |      121 / 133 |         163 / 173 |   15 → 1 |      16.0 → 0.6 |
| 3 of 15 changed    |      159 / 165 |      108 / 119 |         151 / 159 |   15 → 1 |      16.0 → 1.0 |
| Signing in again   |       99 / 105 |        64 / 65 |         103 / 112 |   15 → 1 |      16.0 → 0.6 |

**Mobile, 150 ms, 4 Mbit/s**

| Situation          | Baseline ready | Synclith ready | Synclith verified | Requests | Transferred, kB |
| ------------------ | -------------: | -------------: | ----------------: | -------: | --------------: |
| Empty cache        |      548 / 559 |      534 / 546 |         534 / 546 |   15 → 1 |      16.0 → 9.6 |
| Everything current |      556 / 574 |      354 / 379 |         519 / 550 |   15 → 1 |      16.0 → 0.6 |
| 3 of 15 changed    |      560 / 723 |      358 / 519 |         523 / 690 |   15 → 1 |      16.0 → 1.0 |
| Signing in again   |      387 / 395 |      182 / 184 |         352 / 359 |   15 → 1 |      16.0 → 0.6 |

Synclith also exchanges 0.9 kB over the WebSocket per page load, which the table does not include.

### Loading over HTTP/1.1

The same with at most six parallel requests, as in deployments without HTTP/2.

**Office, 40 ms, 50 Mbit/s**

| Situation          | Baseline ready | Synclith ready | Synclith verified | Requests | Transferred, kB |
| ------------------ | -------------: | -------------: | ----------------: | -------: | --------------: |
| Empty cache        |      278 / 282 |      185 / 193 |         185 / 193 |   15 → 1 |      16.0 → 9.6 |
| Everything current |      272 / 283 |      129 / 144 |         180 / 191 |   15 → 1 |      16.0 → 0.6 |
| 3 of 15 changed    |      263 / 265 |      120 / 130 |         168 / 174 |   15 → 1 |      16.0 → 1.0 |
| Signing in again   |      207 / 213 |        65 / 79 |         111 / 120 |   15 → 1 |      16.0 → 0.6 |

### Updates

| Network                  | Notification: commit to updated page | Recovery: reconnect to updated page | Requests for recovery |
| ------------------------ | -----------------------------------: | ----------------------------------: | --------------------: |
| No added latency         |                              65 / 69 |                             19 / 24 |                     1 |
| Office, 40 ms, 50 Mbit/s |                            115 / 120 |                             62 / 69 |                     1 |
| Mobile, 150 ms, 4 Mbit/s |                            235 / 243 |                           186 / 195 |                     1 |

Notifications include the 50 ms during which the client waits for further changes. Chromium does not delay WebSocket messages when emulating a network, so on a real one, half a round trip has to be added.

### 4 tabs opened at once, with an empty cache

| Measure                   |               Baseline | Synclith |
| ------------------------- | ---------------------: | -------: |
| Requests to open all tabs |                     60 |        2 |
| Transferred, kB           |                   50.2 |      9.8 |
| Requests after one change | 0 (change not noticed) |        1 |

### Server

What one page load costs, 300 loads one after another:

| Case                                                | CPU per load, ms | Elapsed, ms |
| --------------------------------------------------- | ---------------: | ----------: |
| Baseline: 15 requests                               |            34.26 |     22 / 24 |
| Synclith: first load, nothing cached on the server  |            17.19 |     13 / 14 |
| Synclith: first load, payloads cached on the server |             1.49 |   2.4 / 2.9 |
| Synclith: everything current                        |             0.83 |   1.2 / 1.5 |

One committed change, with every connected client downloading it afterwards:

| Connected clients | Notified, ms | All clients updated, ms | CPU for everything, ms | CPU while idle | Memory, MB |
| ----------------- | -----------: | ----------------------: | ---------------------: | -------------: | ---------: |
| 100               |    4.3 / 8.9 |                     156 |                    124 |           0.8% |         97 |
| 500               |      19 / 34 |                     563 |                    639 |             1% |        139 |
| 1000              |      38 / 55 |                    1133 |                   1395 |           1.5% |        190 |

<!-- results:end -->

## Between processes

How long it takes until one server announces what another one has committed, without and with
[signals of PostgreSQL](server.md#signals-of-postgresql). Two servers in one Python process, each with a connection pool of its own, stand for
two processes. 40 commits each, on 2026-12-24, with PostgreSQL 17 in Docker on the same
computer:

| Servers                       | Median |    p95 |
| ----------------------------- | -----: | -----: |
| look at the table each second | 417 ms | 998 ms |
| tell each other               |   5 ms |  35 ms |

The computer was busy with other things. Each row shows the run with the lowest median of three. The medians were between 417
and 632 ms, and between 5 and 18 ms.

```bash
.venv/bin/python benchmarks/signals.py postgresql+psycopg://user:password@localhost/disposable
```

## Reading the results

**The benefit is one round trip and the queries.** With a filled cache, the page does not wait for reference data. What
remains are the requests both applications make: the document, the scripts, and the question who is signed in. The
slower the network, the more this matters.

**The first visit hardly gets faster over HTTP/2.** Fifteen parallel requests take one round trip, just like a single one.
Synclith's advantage there is the smaller load on the server.

**HTTP/1.1 changes the picture,** because browsers queue requests. If your proxy does not offer HTTP/2 yet, enabling it is
the cheapest improvement, with or without Synclith.

**Verification takes as long as before.** Data is verified about when the baseline would have finished loading. The
difference is that nobody waits for it.

**Queries in the demo are fast,** a few milliseconds on SQLite. Slow queries make the baseline slower on every load, and
Synclith only on the first one after a change.

## Method

**Applications.** Both are production builds that share their code except for how they load reference data. There are 15
datasets with 634 entries visible to the user, 48 kB of JSON, 9.6 kB compressed in one response.

**Transport.** A small proxy in `benchmarks/lib.mjs` speaks TLS and HTTP/2 with the browser, as a proxy in production would.
Without it, the limit of six connections would make the baseline look worse than it usually is. HTTP/1.1 is measured separately.

**Network.** "Office" and "Mobile" use Chromium's network emulation with the given latency and bandwidth. It applies to
HTTP, not to WebSocket messages. The simulated latency of the demo applications is not used.

**Measurements** are taken by the applications themselves, with the same code:

- _Ready_: from the start of the navigation, or the click on "Sign in", until the frame in which all reference data is
  on screen
- _Verified_: until all data is known to match the server
- _Requests_ and _transferred_: Resource Timing, reference data only. Chromium counts response bodies as transferred
  and a flat 300 bytes per response for headers.

**Procedure.** Both applications take turns, so that disturbances affect both. The first run of each case is discarded.
Percentiles use the nearest-rank method, so every number was really measured. With 20 repetitions, p95 is the
second-highest value; take it as an indication.

**Client and server are measured separately.** `benchmarks/client.mjs` looks at the browser, `benchmarks/server.py` at CPU time,
elapsed time and memory of the server process, without a browser.

**Situations:**

| Name               | Preparation                                                                |
| ------------------ | -------------------------------------------------------------------------- |
| Empty cache        | IndexedDB is deleted. Scripts and fonts remain in the HTTP cache for both. |
| Everything current | Reload                                                                     |
| 3 of 15 changed    | Three datasets change while the page is closed                             |
| Signing in again   | Sign out, sign in as the same user                                         |
| Notification       | A change is committed from outside of the browser                          |
| Recovery           | Cut the connection, change a dataset, reconnect                            |
| Several tabs       | Four tabs open at the same moment                                          |

## Repeating it

```bash
npm run build && node benchmarks/client.mjs
```

```bash
.venv/bin/pip install psutil && .venv/bin/python benchmarks/server.py
```

```bash
node benchmarks/report.mjs
```

The first takes about ten minutes, the second one minute. The third writes the results into this page and the README. For a
quick look, use `--runs 3` and `--out /tmp/quick.json`. Close other programs, and connect a laptop to power.

## Measuring your own system

**1. Record what happens now.** Add this to the page, before anything else runs, and collect the results for a week:

```js
new PerformanceObserver((list) => {
  const requests = list
    .getEntries()
    .filter((entry) => /\/api\/(countries|currencies|statuses)/.test(entry.name)); // your endpoints
  if (requests.length === 0) return;
  const start = Math.min(...requests.map((entry) => entry.startTime));
  const end = Math.max(...requests.map((entry) => entry.responseEnd));
  const bytes = requests.reduce((sum, entry) => sum + entry.transferSize, 0);
  report({
    count: requests.length,
    duration: end - start,
    bytes,
    protocol: requests[0].nextHopProtocol,
  });
}).observe({ type: 'resource', buffered: true });
```

Look at median and p95, separately for sign-in and reload, and by network and location. Note the protocol:
`http/1.1` explains a lot.

**2. Agree on targets,** for example those [proposed here](problem.md#target-values).

**3. Introduce Synclith for some of the users,** and collect the same values from `client.metrics()` and the `ready` event.
`fromCache: true` and `durationMs` tell how long these users wait.

**4. Compare the server:** requests per minute to the old endpoints and to `/sync`, their CPU time, and database queries.

**5. Judge by users, not by averages.** Someone who opens the application once a week benefits less than someone who
opens it ten times a day.
