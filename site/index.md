---
layout: page
sidebar: false
title: Reference data. Always in sync.
titleTemplate: Synclith
---

<Home>
<template #server>

```python
from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app

store = SQLAlchemyVersionStore(engine)
sync = Synclith(
    store,
    identify=lambda user: user.id,
    secret=SECRET,
)


@sync.dataset("countries")
def countries():
    with SessionLocal() as session:
        rows = session.scalars(select(Country))
        return [row.as_dict() for row in rows]


# From now on, every commit announces itself.
track(sync, SessionLocal, {Country: "countries"})

app.mount("/api/synclith", create_app(sync, current_user))
```

</template>
<template #client>

```ts
import { createComposables } from '@synclith/vue';
import { createSynclith } from 'synclith';

interface ReferenceData {
  countries: { code: string; name: string }[];
}

export const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  datasets: { countries: {} },
});

export const { useDataset } = createComposables(reference);

// After sign-in
await reference.activate(contextKey);

// In any component
const { data: countries, isReady } = useDataset('countries', []);
```

</template>
</Home>
