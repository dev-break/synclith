# Getting started

This guide adds Synclith to a FastAPI application with SQLAlchemy and a Vue frontend. It takes one file
on each side.

Every client works with every server. With React, only the [part about using the data](#with-react) differs. With Node.js,
follow the [guide for it](server-node.md) instead of the first section. The
[examples](../examples/README.md) show the same application in all four combinations.

## Server

```bash
pip install "synclith[fastapi,sqlalchemy]"
```

```python
# reference.py
import os

from sqlalchemy import select
from starlette.requests import HTTPConnection

from synclith import StaleReferenceError, Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app, stale_reference_handler

from .database import SessionLocal, engine
from .models import Country, Department, TaxRate, User
from .sessions import user_from_cookie

store = SQLAlchemyVersionStore(engine)
store.create_tables()  # or manage them with Alembic, see the server guide

sync: Synclith[User] = Synclith(
    store,
    identify=lambda user: f"{user.org_id}:{user.id}",
    secret=os.environ["SYNCLITH_SECRET"],
)


@sync.dataset("countries")
def countries():
    with SessionLocal() as session:
        return [{"code": c.code, "name": c.name} for c in session.scalars(select(Country))]


@sync.dataset("departments", partition=lambda user: str(user.org_id))
def departments(view):
    with SessionLocal() as session:
        rows = session.scalars(select(Department).where(Department.org_id == int(view.partition)))
        return [{"id": d.id, "name": d.name} for d in rows]


@sync.dataset("tax-rates", access=lambda user: user.can_create_invoices)
def tax_rates():
    with SessionLocal() as session:
        return [
            {"code": t.code, "percent": float(t.percent)} for t in session.scalars(select(TaxRate))
        ]


# Any change to these models through SessionLocal now produces a new version.
track(
    sync,
    SessionLocal,
    {
        Country: "countries",
        Department: ("departments", "org_id"),
        TaxRate: "tax-rates",
    },
)


def current_user(connection: HTTPConnection) -> User | None:
    return user_from_cookie(connection.cookies.get("session"))


def install(app):
    app.mount("/api/synclith", create_app(sync, authenticate=current_user))
    app.add_exception_handler(StaleReferenceError, stale_reference_handler)
```

Return the context key wherever your application describes the signed-in user:

```python
@app.get("/api/me")
def me(user: User = Depends(require_user)):
    return {"name": user.name, "context": sync.context_key(user)}
```

Check it before touching the frontend. With the session cookie of a signed-in user:

```bash
curl --cookie "session=…" http://localhost:8000/api/synclith/manifest
```

## Client

```bash
npm install synclith @synclith/vue
```

```ts
// reference.ts
import { createComposables } from '@synclith/vue';
import { createSynclith } from 'synclith';

interface ReferenceData {
  countries: { code: string; name: string }[];
  departments: { id: number; name: string }[];
  'tax-rates': { code: string; percent: number }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: {
    countries: {},
    departments: {},
    'tax-rates': { policy: 'verify-first' },
  },
});

export const { useDataset, useSyncStatus } = createComposables(reference);
```

Tell it who is signed in:

```ts
// after sign-in, and on page load once the session is known
const me = await fetch('/api/me').then((response) => response.json());
await reference.activate(me.context);
await reference.ready();

// on sign-out
await reference.deactivate();
```

`activate()` resolves when the cache has been read. `ready()` resolves when everything can be used, which
with a filled cache is immediately afterwards.

React to sessions that end elsewhere:

```ts
reference.onEvent((event) => {
  if (
    event.type === 'unauthorized' ||
    event.type === 'context_mismatch' ||
    (event.type === 'deactivated' && event.origin === 'tab')
  ) {
    router.push('/sign-in');
  }
});
```

Use the data:

```vue
<script setup lang="ts">
import { useDataset } from './reference';

const { data: countries, isReady, error } = useDataset('countries', []);
</script>

<template>
  <p v-if="error && !isReady">Countries could not be loaded.</p>
  <select v-else :disabled="!isReady">
    <option v-for="country in countries" :key="country.code" :value="country.code">
      {{ country.name }}
    </option>
  </select>
</template>
```

That is all. The component updates when somebody changes a country.

### With React

Install `@synclith/react` instead of `@synclith/vue`. In `reference.ts`, replace the import of `createComposables` and the last
line. Everything else stays:

```tsx
import { createHooks } from '@synclith/react';

export const { useDataset, useSyncStatus } = createHooks(reference);
```

```tsx
import { useDataset } from './reference';

export function CountrySelect() {
  const { data: countries, isReady, error } = useDataset('countries', []);
  if (error && !isReady) return <p>Countries could not be loaded.</p>;
  return (
    <select disabled={!isReady}>
      {countries.map(({ code, name }) => (
        <option key={code} value={code}>
          {name}
        </option>
      ))}
    </select>
  );
}
```

## Protect what must not go wrong

Send the versions along with operations that depend on reference data:

```ts
const response = await fetch('/api/invoices', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ ...form, versions: reference.versions(['tax-rates']) }),
});

if (response.status === 409) {
  const refreshed = await reference.resolveStale(await response.json());
  if (refreshed) {
    // The form shows the current rates now. Ask the user to check and send it again.
  }
}
```

Check them in the transaction of the operation:

```python
@app.post("/api/invoices")
def create_invoice(body: InvoiceIn, user: User = Depends(require_user)):
    with SessionLocal.begin() as session:
        sync.require_current(user, body.versions, datasets=["tax-rates"], tx=session)
        rate = session.get_one(TaxRate, body.tax_code)
        ...
```

## See it work

1. Reload the page with the network tab open. There is one request to `/api/synclith/sync`, and its answer
   contains no data.
2. Change a country in your admin interface. The open page shows it a moment later.
3. Stop the server while the page is open. The countries stay on screen. Start it again and change one: the page shows it
   without a reload.

Next: the [client guide](client.md), the server guide for [Python](server.md) or [Node.js](server-node.md), or the
[plan for an existing application](integration.md).
