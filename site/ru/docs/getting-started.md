# Начало работы {#getting-started}

В этом руководстве Synclith добавляется в приложение на FastAPI с SQLAlchemy и фронтендом на Vue. С каждой
стороны достаточно одного файла.

Любой клиент работает с любым сервером. С React отличается только [часть, где используются данные](#with-react). Для Node.js вместо
первого раздела откройте [руководство для него](server-node.md). [Примеры](../examples/README.md) показывают одно и то же приложение во
всех четырёх сочетаниях.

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

Возвращайте ключ контекста там, где приложение отдаёт сведения о вошедшем пользователе:

```python
@app.get("/api/me")
def me(user: User = Depends(require_user)):
    return {"name": user.name, "context": sync.context_key(user)}
```

Проверьте сервер, прежде чем браться за фронтенд. Понадобится сессионная cookie вошедшего пользователя:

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

Сообщите клиенту, кто вошёл:

```ts
// after sign-in, and on page load once the session is known
const me = await fetch('/api/me').then((response) => response.json());
await reference.activate(me.context);
await reference.ready();

// on sign-out
await reference.deactivate();
```

Промис `activate()` завершается, когда прочитан кеш. Промис `ready()` завершается, когда можно использовать
все данные. При заполненном кеше это происходит сразу после чтения.

Обработайте случаи, когда сессия закончилась в другом месте:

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

Используйте данные:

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

Это всё. Когда кто-нибудь изменит страну, компонент обновится.

### С React {#with-react}

Установите `@synclith/react` вместо `@synclith/vue`. В `reference.ts` замените импорт `createComposables` и последнюю строку. Остальное не
меняется:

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

## Защитите то, где ошибка недопустима {#protect-what-must-not-go-wrong}

Передавайте версии вместе с операциями, которые зависят от справочных данных:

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

Проверяйте их в транзакции самой операции:

```python
@app.post("/api/invoices")
def create_invoice(body: InvoiceIn, user: User = Depends(require_user)):
    with SessionLocal.begin() as session:
        sync.require_current(user, body.versions, datasets=["tax-rates"], tx=session)
        rate = session.get_one(TaxRate, body.tax_code)
        ...
```

## Посмотрите, как это работает {#see-it-work}

1. Откройте вкладку Network и перезагрузите страницу. К `/api/synclith/sync` уходит один запрос, и в ответе
   на него нет данных.
2. Измените страну в своём интерфейсе администратора. Открытая страница покажет изменение через мгновение.
3. Остановите сервер, не закрывая страницу. Страны останутся на экране. Снова запустите сервер и измените одну из них:
   страница покажет изменение без перезагрузки.

Дальше: [руководство по клиенту](client.md), руководство по серверу для [Python](server.md) или [Node.js](server-node.md) или
[план для существующего приложения](integration.md).
