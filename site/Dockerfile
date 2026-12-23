# syntax=docker/dockerfile:1
# Website and documentation: static files behind nginx.
# Build from the repository root: docker build -f site/Dockerfile .

FROM node:24-alpine AS build
WORKDIR /src
COPY site/package.json site/package-lock.json site/
RUN npm ci --prefix site --ignore-scripts --no-audit --no-fund
# The site shows the documentation, the logo, the measurements and the library itself.
COPY docs docs
COPY brand brand
COPY benchmarks/results/client.json benchmarks/results/
COPY packages/client/package.json packages/client/
COPY packages/client/src packages/client/src
COPY site site
RUN npm run build --prefix site

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/site/.vitepress/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --start-interval=1s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
