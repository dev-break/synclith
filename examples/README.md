# Examples

One small application, written with each of the packages. You sign in as Alice or Bob, see tax rates, and place an order.
Every frontend works with every server, because they all speak the same [protocol](../docs/protocol.md).

|                    | Express, `node`                 | FastAPI, `python`                 |
| ------------------ | ------------------------------- | --------------------------------- |
| **Vue**, `vue`     | `npm run example -- vue node`   | `npm run example -- vue python`   |
| **React**, `react` | `npm run example -- react node` | `npm run example -- react python` |

```bash
npm ci && npm run build:packages
```

```bash
npm run example -- react node
```

Python needs a virtual environment, see [CONTRIBUTING.md](../CONTRIBUTING.md#setup). Then open <http://localhost:5173>.

## What to try

- Open it twice, as Alice and as Bob in a private window. Change a rate as Alice. Bob sees it at once.
- Reload with the network tab open. The page is complete before the only request, to `/api/synclith/sync`, is answered.
- Stop the server. The page keeps working, and tells you that there are no live updates. Start it again.
- Sign in as Bob. The discounts are gone, and nothing in the page or in its storage says that there are any.

## Where to look

| File                                         | Shows                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`shared/reference.ts`](shared/reference.ts) | The client. It is the same for both frameworks.                                     |
| [`shared/api.ts`](shared/api.ts)             | Signing in and out, sessions that end elsewhere, a critical operation               |
| [`vue/src`](vue/src)                         | Composables in components                                                           |
| [`react/src`](react/src)                     | Hooks in components                                                                 |
| [`node/server.ts`](node/server.ts)           | Datasets, a change with its version, a protected operation, with Express and SQLite |
| [`python/server.py`](python/server.py)       | The same with FastAPI and SQLAlchemy                                                |

They run as browser tests in all four combinations, see [`e2e/examples.spec.ts`](../e2e/examples.spec.ts). There are no
passwords and no real sessions, so do not take that part over.
