# Жұмысты бастау {#getting-started}

Бұл нұсқаулық Synclith-ті SQLAlchemy қолданатын FastAPI қолданбасына және Vue фронтендіне қосуды көрсетеді. Әр
жақта бір файл жеткілікті.

Кез келген клиент кез келген сервермен жұмыс істейді. React-пен тек [деректер қолданылатын бөлігі](#with-react) басқаша. Node.js үшін
бірінші бөлімнің орнына [соған арналған нұсқаулықты](server-node.md) ашыңыз. [Мысалдар](../examples/README.md) бір қолданбаны төрт
үйлесімнің бәрінде көрсетеді.

## Сервер {#server}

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

Қолданбаңыз жүйеге кірген пайдаланушы туралы мәлімет беретін әр жерде контекст кілтін де қайтарыңыз:

```python
@app.get("/api/me")
def me(user: User = Depends(require_user)):
    return {"name": user.name, "context": sync.context_key(user)}
```

Фронтендке кіріспес бұрын мұны тексеріп алыңыз. Жүйеге кірген пайдаланушының сессия cookie файлымен:

```bash
curl --cookie "session=…" http://localhost:8000/api/synclith/manifest
```

## Клиент {#client}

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

Клиентке жүйеге кім кіргенін хабарлаңыз:

```ts
// after sign-in, and on page load once the session is known
const me = await fetch('/api/me').then((response) => response.json());
await reference.activate(me.context);
await reference.ready();

// on sign-out
await reference.deactivate();
```

`activate()` промисі кэш оқылғанда орындалады. `ready()` промисі барлық деректі қолдануға болатын кезде орындалады.
Кэш толы болса, бұл кэш оқылғаннан кейін бірден болады.

Сессия басқа жерде аяқталған жағдайды өңдеңіз:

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

Деректерді пайдаланыңыз:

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

Осымен бітті. Біреу ел туралы жазбаны өзгерткенде, компонент жаңарады.

### React-пен {#with-react}

`@synclith/vue` орнына `@synclith/react` орнатыңыз. `reference.ts` ішінде `createComposables` импортын және соңғы жолды ауыстырыңыз.
Қалғанының бәрі сол күйінде қалады:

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

## Қателесуге болмайтын операцияларды қорғау {#protect-what-must-not-go-wrong}

Анықтамалық деректерге тәуелді операциялармен бірге нұсқаларды да жіберіңіз:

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

Оларды сол операцияның транзакциясы ішінде тексеріңіз:

```python
@app.post("/api/invoices")
def create_invoice(body: InvoiceIn, user: User = Depends(require_user)):
    with SessionLocal.begin() as session:
        sync.require_current(user, body.versions, datasets=["tax-rates"], tx=session)
        rate = session.get_one(TaxRate, body.tax_code)
        ...
```

## Қалай жұмыс істейтінін көру {#see-it-work}

1. Браузердің Network қойындысын ашып, бетті қайта жүктеңіз. `/api/synclith/sync` мекенжайына бір ғана сұраныс
   жіберіледі және оның жауабында деректер болмайды.
2. Әкімші интерфейсінде бір елді өзгертіңіз. Ашық тұрған бет оны сәлден кейін көрсетеді.
3. Бет ашық тұрғанда серверді тоқтатыңыз. Елдер экранда қала береді. Серверді қайта іске қосып, бір елді өзгертіңіз: бет
   өзгерісті қайта жүктеусіз көрсетеді.

Әрі қарай: [клиент нұсқаулығы](client.md), [Python](server.md) немесе [Node.js](server-node.md) үшін сервер нұсқаулығы немесе
[бұрыннан бар қолданбаға енгізу жоспары](integration.md).
