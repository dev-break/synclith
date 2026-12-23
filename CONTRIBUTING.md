# Contributing

Bug reports, documentation fixes and code are welcome. For anything larger than a fix, please
open an issue first, so that nobody writes code that cannot be merged.

## Setup

You need Node.js 22.12 or later, Python 3.11 or later, and Docker if you want to test against
PostgreSQL or build the demo images.

```bash
npm ci
```

```bash
python3 -m venv .venv && .venv/bin/pip install -e apps/shared/backend -e packages/server --group packages/server/pyproject.toml:dev
```

```bash
npm run build:client
```

## Layout

| Path                              | Content                                              |
| --------------------------------- | ---------------------------------------------------- |
| `packages/client`                 | npm package: client engine and Vue integration       |
| `packages/server`                 | PyPI package: versioning, protocol, notifications    |
| `protocol`                        | Test vectors both packages have to agree on          |
| `apps/shared`                     | Interface and business logic of the demo application |
| `apps/baseline`, `apps/optimized` | The two demos. They contain only what differs        |
| `site`                            | Website, and the documentation in Russian and Kazakh |
| `e2e`, `benchmarks`               | Browser tests and measurements                       |

## Running things

Start a demo with hot reload. It prints the address when it is ready:

```bash
npm run dev optimized
```

| Command                                                     | What it runs                                      |
| ----------------------------------------------------------- | ------------------------------------------------- |
| `npm test`                                                  | Client tests, including against the Python server |
| `cd packages/server && ../../.venv/bin/pytest -n auto`      | Server tests on SQLite                            |
| `npm run build && npm run e2e`                              | Browser tests against production builds           |
| `npm run lint && npm run typecheck && npm run format:check` | Static checks for TypeScript                      |
| `.venv/bin/ruff check . && .venv/bin/ruff format --check .` | Static checks for Python                          |

The browser tests need Chromium once: `npx playwright install chromium`.

Server tests also run on PostgreSQL if you point them at a disposable database:

```bash
docker run -d --rm --name synclith-pg -e POSTGRES_USER=synclith -e POSTGRES_PASSWORD=synclith -e POSTGRES_INITDB_ARGS="--locale-provider=icu --icu-locale=en-US" -p 127.0.0.1:55432:5432 postgres:17-alpine
```

```bash
cd packages/server && SYNCLITH_TEST_POSTGRES_URL=postgresql+psycopg://synclith:synclith@127.0.0.1:55432/synclith ../../.venv/bin/pytest -n auto
```

## Website

The site has dependencies of its own. It shows the English documentation from `docs`, and the library itself runs on its first page.

```bash
npm ci --prefix site && npm run dev --prefix site
```

When you change a page in `docs`, change `site/ru/docs` and `site/kk/docs` as well. A pull request without translations is
welcome too, just say so. This compares headings, links, code and tables, and notices pages that were forgotten:

```bash
node site/scripts/check-translations.mjs
```

Tests of the site run against its production build:

```bash
npm run build --prefix site && npx playwright test -c site/playwright.config.ts
```

## Branches

The name of a branch says what it is for:

- `feature/…` for everything new, including documentation and tools, for example `feature/svelte-bindings`
- `bugfix/…` for corrections, for example `bugfix/late-answers`

GitHub refuses other names in this repository. Only `main` and the branches of Dependabot are exempt. Changes reach `main`
through pull requests, which are squashed: the title becomes the commit message.

## Expectations

- A synchronization bug is fixed together with a test that fails without the fix. Most races can
  be reproduced exactly with `packages/client/test/fake-server.ts`, which holds answers back.
- Changes to the wire format need a matching change in `docs/protocol.md`, in both packages and
  in `protocol/version-vectors.json` where it applies.
- Performance claims come with a measurement anyone can repeat.
- The core packages have no runtime dependencies. There has to be a very good reason to add one.

By contributing you agree that your work is published under the [MIT license](LICENSE) and that
you follow the [code of conduct](CODE_OF_CONDUCT.md).
