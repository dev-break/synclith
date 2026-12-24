# syntax=docker/dockerfile:1
# Halden with Synclith: frontend and backend in one image, one port, one origin.
# Build from the repository root: docker build -f apps/optimized/Dockerfile .

FROM node:26-alpine AS web
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/client/package.json packages/client/
COPY packages/vue/package.json packages/vue/
COPY apps/shared/ui/package.json apps/shared/ui/
COPY apps/optimized/web/package.json apps/optimized/web/
# npm needs every workspace of the lockfile to exist.
COPY apps/baseline/web/package.json apps/baseline/web/
COPY packages/react/package.json packages/react/
COPY packages/server-node/package.json packages/server-node/
COPY conformance/package.json conformance/
COPY examples/vue/package.json examples/vue/
COPY examples/react/package.json examples/react/
COPY examples/node/package.json examples/node/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages/tsconfig.base.json packages/
COPY packages/client packages/client
COPY packages/vue packages/vue
RUN npm run build -w synclith && npm run build -w @synclith/vue
COPY apps/shared apps/shared
COPY apps/optimized/web apps/optimized/web
RUN npm run build -w @halden/optimized-web

FROM python:3.13-slim AS server
WORKDIR /src
RUN python -m venv /venv
COPY apps/shared/backend/requirements.lock ./
RUN /venv/bin/pip install --no-cache-dir --disable-pip-version-check -r requirements.lock
COPY packages/server/pyproject.toml packages/server/README.md packages/server/LICENSE packages/server/
COPY packages/server/src packages/server/src
COPY apps/shared/backend apps/shared/backend
RUN /venv/bin/pip install --no-cache-dir --disable-pip-version-check --no-deps "./packages/server[starlette,sqlalchemy]" ./apps/shared/backend \
  && /venv/bin/pip uninstall --yes pip

FROM python:3.13-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PATH=/venv/bin:$PATH \
    PORT=8000 DATABASE_PATH=/data/halden.db STATIC_DIR=/app/static
RUN useradd --system --uid 10001 --home-dir /app app && install -d -o app /data
WORKDIR /app
# Health checks run inside the container, and the base image has neither curl nor wget.
COPY --from=busybox:1.37-musl /bin/busybox /usr/local/bin/wget
COPY --from=server /venv /venv
COPY --from=web /src/apps/optimized/web/dist static
COPY apps/optimized/server/main.py main.py
USER app
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --start-interval=1s \
  CMD wget -q -O /dev/null http://127.0.0.1:$PORT/healthz || exit 1
# One worker: SQLite and the visitors' workspaces live in this container. "exec" makes
# uvicorn receive SIGTERM directly, so connections are closed properly on shutdown.
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port $PORT --proxy-headers --forwarded-allow-ips='*' --timeout-graceful-shutdown 5"]
