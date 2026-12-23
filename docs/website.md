# Website

<https://synclith.devbreak.dev> is built from `site` in this repository. It consists of static files behind nginx.

## Run it

```bash
docker build -t synclith-site -f site/Dockerfile . && docker run --rm -p 8082:8080 synclith-site
```

Then open <http://localhost:8082>. `docker compose up --build` starts it together with the demo applications.

## Coolify

A third application from the same repository:

1. **New Resource** → **Git Repository (with GitHub App)**, then the app and the repository. Every push to `main` is deployed.
2. **Build Pack**: `Dockerfile`, not the suggested Docker Compose
3. **Base Directory**: `/`
4. **Dockerfile Location**: `/site/Dockerfile`
5. **Ports Exposes**: `8080`
6. **Domains**: `https://synclith.devbreak.dev`
7. Deploy.

It needs no environment variables and no storage. The image has its own health check. If you enable the one in the dashboard,
use the path `/healthz` and port `8080`.

## Languages

English pages have no prefix, Russian ones start with `/ru/`, Kazakh ones with `/kk/`. On the first visit to a page without a
prefix, the first of these languages in the browser's settings is chosen, and English if there is none. The choice in the language
menu is remembered. An address with a language in it always shows that language.
