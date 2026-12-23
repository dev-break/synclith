# Demo applications

Halden is a fictional back office for invoices. It exists twice:

|                   | Baseline                                                              | Optimized              |
| ----------------- | --------------------------------------------------------------------- | ---------------------- |
| Reference data    | 15 parallel requests on sign-in and page load                         | Synclith               |
| After a change    | visible after the next full load                                      | visible by itself      |
| Refused operation | loads all 15 datasets again                                           | loads what has changed |
| Everything else   | identical: interface, business logic, data, server, middleware, build |                        |

`apps/shared` contains everything they have in common. What differs is in `apps/baseline` and `apps/optimized`: one
file on the server and one on the client. The baseline is written the way such applications usually are. It requests
in parallel, compresses responses, and does nothing slowly on purpose.

## Online

- Optimized: <https://synclith-demo.devbreak.dev>
- Baseline: <https://synclith-baseline.devbreak.dev>

## Run both with Docker

```bash
docker compose up --build
```

Baseline: <http://localhost:8080>. Optimized: <http://localhost:8081>. Other ports: `BASELINE_PORT=9000 OPTIMIZED_PORT=9001 docker compose up --build`.

A single one:

```bash
docker build -t halden-optimized -f apps/optimized/Dockerfile . && docker run --rm -p 8081:8000 halden-optimized
```

Both images are built from the root of the repository, because they share code.

## What to try

Sign in as anyone; there are no passwords. Then open the **Performance Lab**. It measures the page you are using and
offers a button for each situation: first visit, reload, signing in again, a change by somebody else, lost
connections, several tabs, other users, changed permissions, and an invoice with an outdated tax rate. Next to it,
a timeline shows every request, notification and update.

The most instructive comparison is to open the same scenario in both applications side by side.

**Numbers in the lab** come from the browser's Resource Timing and `performance.now()`.

- _Interface ready_: from navigation or click until the page was painted with all reference data
- _Data verified_: until all data was known to match the server. In the baseline both are the same moment.
- _Transferred_: HTTP headers and bodies of reference data requests. The WebSocket is counted separately.

**Simulated latency** delays every API request on the server by the same amount in both applications. It is off by
default, set per browser, and announced at the top of every page while active.

## Visitors

Every browser gets its own copy of the data, called a workspace, when it signs in for the first time. Changes, roles and
scenarios affect only this workspace. Workspaces are deleted after 24 hours without use. If there are too many, the
longest unused ones go first.

## Configuration

Everything has a default. No configuration is needed to start.

| Variable               | Default           | Meaning                                                                     |
| ---------------------- | ----------------- | --------------------------------------------------------------------------- |
| `PORT`                 | `8000`            | Port inside the container                                                   |
| `DATABASE_PATH`        | `/data/halden.db` | SQLite file. Created and filled automatically.                              |
| `COUNTERPART_URL`      |                   | Address of the other demo. The interface then links to it.                  |
| `SIMULATED_LATENCY_MS` | `0`               | Initial latency for visitors who have not chosen one                        |
| `WORKSPACE_TTL_HOURS`  | `24`              | Unused workspaces are deleted after this time                               |
| `MAX_WORKSPACES`       | `300`             | Upper limit. A workspace takes about 100 kB.                                |
| `SYNCLITH_SECRET`      |                   | Optimized only. Key for the digests sent to browsers. Any long random text. |
| `PAYLOAD_CACHE_SIZE`   | `256`             | Optimized only. Serialized datasets kept in memory.                         |

**Storage.** `/data` contains only demo data. Without a volume, visitors start over after a deployment, and nothing
else happens.

**One instance.** Each application runs in a single process with SQLite. Do not scale the containers.

## Coolify

You create two applications from the same repository. They are independent and may run on different servers. The addresses
below are those of the public demo. Use your own if you deploy a copy.

### Baseline

1. In your project: **New Resource** → **Git Repository (with GitHub App)**. Choose the app and the repository. From then on, every push to the branch is deployed. **Public Git Repository** works as well, but without that.
2. **Build Pack**: `Dockerfile`. Coolify suggests Docker Compose, because it finds `docker-compose.yml`. That file is meant for your own computer.
3. **Base Directory**: `/`
4. **Dockerfile Location**: `/apps/baseline/Dockerfile`
5. **Ports Exposes**: `8000`
6. **Domains**: `https://synclith-baseline.devbreak.dev`
7. **Environment Variables**: `COUNTERPART_URL` with the value `https://synclith-demo.devbreak.dev`
8. Deploy.

### Optimized

The same, with these differences:

- **Dockerfile Location**: `/apps/optimized/Dockerfile`
- **Domains**: `https://synclith-demo.devbreak.dev`
- **Environment Variables**: `COUNTERPART_URL` with the value `https://synclith-baseline.devbreak.dev`, and `SYNCLITH_SECRET` with a long random value, for example from `openssl rand -hex 32`

### Optional, for both

- **Persistent Storage** → **Volume Mount** with the destination `/data`. Use a volume, not a bind mount: the application
  runs as user 10001, and a directory of the server would first have to belong to that user.
- **Health check**: nothing to do. The images bring one along. If you enable the check in the dashboard, it replaces
  this one. Use the path `/healthz` and port `8000`.

### Behind the proxy

- Enter domains with `https://`, so that Coolify requests certificates. Browsers open `.dev` addresses over HTTPS only.
- HTTPS and WebSockets need no configuration. The Coolify proxy (Traefik) passes both on. The public
  demos run in Coolify 4.7, behind Cloudflare.
- Behind Cloudflare's proxy, set the SSL/TLS mode to Full or Full (strict). Flexible leads to a
  [redirect loop](https://coolify.io/docs/troubleshoot/applications/too-many-redirects). WebSockets have to be enabled
  under Network.
- Cloudflare's Web Analytics adds a script to every page. The content security policy of the applications blocks it. That leaves a message in the browser's console and has no other effect.
- Frontend, API and WebSocket use the same domain, so there is no CORS to configure.
- The applications trust `X-Forwarded-*` headers. Do not expose port 8000 to the internet directly.
- On `SIGTERM` connections are closed properly. Browsers reconnect to the new container by themselves.

**If live updates do not work,** the status line says "Live updates interrupted". Look at the browser's network tab: `/api/synclith/events`
has to answer with status 101. If it is closed with code 4403, a proxy has changed the `Host` header.

## Development

```bash
npm run dev optimized
```

This starts the server with automatic reload on port 8102 and Vite on <http://localhost:5174>. The baseline uses 8101 and
<http://localhost:5173>. See [CONTRIBUTING.md](../CONTRIBUTING.md#setup) for the installation.
