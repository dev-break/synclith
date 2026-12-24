# Руководство по клиенту {#client-guide}

- [Параметры](#options)
- [Параметры справочника](#dataset-options)
- [Состояния](#states)
- [Методы](#methods)
- [Vue](#vue)
- [Pinia и Vuex](#pinia-and-vuex)
- [React](#react)
- [Redux и Zustand](#redux-and-zustand)
- [Другие фреймворки](#other-frameworks)
- [Аутентификация](#authentication)
- [Если WebSocket у вас уже есть](#using-a-websocket-you-already-have)
- [Как показать состояние синхронизации](#showing-the-state-of-synchronization)
- [Мониторинг](#monitoring)
- [Поддержка браузеров](#browser-support)

## Параметры {#options}

```ts
createSynclith<ReferenceData>({ baseUrl: '/api/synclith', datasets: { countries: {} } });
```

| Параметр                     | По умолчанию                    | Описание                                                                                         |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `datasets`                   | обязателен                      | Все справочники, которые использует приложение, см. [ниже](#dataset-options)                     |
| `baseUrl`                    | обязателен¹                     | Адрес, по которому подключена серверная библиотека                                               |
| `namespace`                  | `default`                       | Разделяет несколько приложений на одном origin                                                   |
| `headers`                    |                                 | Колбэк с дополнительными заголовками, вызывается при каждом запросе                              |
| `fetch`, `credentials`       | как в браузере                  | Передаются в `fetch`                                                                             |
| `timeoutMs`                  | 15 000                          | Предельное время запроса                                                                         |
| `channel`                    | WebSocket на `<baseUrl>/events` | Параметры для него, `externalChannel().channel`, свой канал или `false`, если нужен только опрос |
| `storage`                    | `indexeddb`                     | `memory` или ваша реализация `CacheStorage`                                                      |
| `tabs`                       | `true`                          | Взаимодействовать с другими вкладками                                                            |
| `revalidateIntervalMs`       | 5 минут                         | Интервал проверок, пока уведомления приходят                                                     |
| `fallbackIntervalMs`         | 30 секунд                       | Интервал проверок без соединения                                                                 |
| `confirmationTtlMs`          | 60 секунд                       | Сколько действует подтверждение без соединения                                                   |
| `revalidateOnVisibleAfterMs` | 1 минута                        | Проверять, если пользователь вернулся спустя это время                                           |
| `notificationDelayMs`        | 50                              | Уведомления, пришедшие за это время, объединяются в один запрос                                  |
| `notificationJitterMs`       | 0                               | Случайная дополнительная задержка. Задайте около 1000, если подключены тысячи пользователей.     |
| `retentionMs`                | 30 дней                         | Неиспользуемые контексты удаляются спустя это время                                              |
| `tabLockTimeoutMs`           | 5000                            | Сколько ждать другую вкладку                                                                     |
| `transport`                  | HTTP                            | Заменяет `baseUrl`, `headers`, `fetch`, `credentials` и `timeoutMs`                              |

¹ Если не задан `transport`.

## Параметры справочника {#dataset-options}

| Параметр   | По умолчанию  | Описание                                                                                                                                                                                                     |
| ---------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `policy`   | `cache-first` | `cache-first` показывает копию из кеша и проверяет её в фоне. `verify-first` не отдаёт её, пока сервер её не подтвердил, а также когда стало известно о более новой версии и когда срок подтверждения истёк. |
| `preload`  | `true`        | Загружать при активации. Иначе при первом использовании.                                                                                                                                                     |
| `persist`  | `true`        | Держать копию в хранилище браузера. Отключайте для конфиденциальных данных.                                                                                                                                  |
| `schema`   |               | Структура, которую понимает эта сборка. Данные с другой структурой не показываются.                                                                                                                          |
| `validate` |               | Возвращает `false` для данных, которые нельзя использовать. Вызывается и для данных из кеша, и для полученных.                                                                                               |

Не злоупотребляйте `verify-first`. С этой политикой интерфейсу приходится ждать сервера, а Synclith нужен
именно для того, чтобы этого избежать. Для большинства критичных решений проверки на сервере достаточно, и это
лучший вариант.

**Изменение структуры справочника.** Увеличьте `schema` с обеих сторон и сначала разверните сервер. Страницы,
которые ещё открыты, сохранят то, что у них есть, и сообщат об ошибке `schema_mismatch`. Это подходящий момент, чтобы
предложить перезагрузку.

## Состояния {#states}

`client.get(name)` возвращает объект, который при каждом изменении заменяется новым:

| Свойство                   | Описание                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `data`                     | Данные. `undefined`, если `status` не `ready`. Объект общий для всех, кто его читает, поэтому не изменяйте его. |
| `status`                   | `idle`, `loading`, `ready`, `unavailable`, `error`                                                              |
| `freshness`                | `none`, `unconfirmed`, `confirmed`, `stale` (известна более новая версия)                                       |
| `refreshing`               | Запрос за этими данными уже отправлен                                                                           |
| `error`                    | Последняя ошибка. При `status: 'ready'` это значит, что обновить данные не удалось, но сами они на месте.       |
| `version`                  | Версия данных                                                                                                   |
| `latestVersion`            | Самая новая версия на сервере, о которой известно                                                               |
| `source`                   | `cache`, `network` или `tab`                                                                                    |
| `updatedAt`, `confirmedAt` | Метки времени в миллисекундах                                                                                   |

## Методы {#methods}

| Метод                       | Назначение                                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activate(context)`         | Начать работу для пользователя. Промис завершается, когда прочитан кеш.                                                                            |
| `deactivate({ purge })`     | Остановить работу. Состояние очищается ещё до возврата из метода. `purge` удаляет и сохранённые данные, а если это не удалось, промис отклоняется. |
| `ready(names?)`             | Промис завершается, когда справочники можно использовать. По умолчанию ждёт все предзагружаемые                                                    |
| `load(name)`                | Промис возвращает данные, как только это позволяет политика                                                                                        |
| `get(name)`                 | Текущее состояние, синхронно                                                                                                                       |
| `subscribe(name, listener)` | Вызывает `listener` при каждом изменении, возвращает функцию для отмены подписки                                                                   |
| `check(names?)`             | Сравнить версии сейчас и загрузить то, что устарело                                                                                                |
| `reload(names?)`            | Загрузить независимо от версий                                                                                                                     |
| `clearCache()`              | Удалить копии текущего пользователя и загрузить их заново                                                                                          |
| `versions(names)`           | Версии, которые нужно отправить с критичной операцией                                                                                              |
| `resolveStale(body)`        | Обновить то, от чего зависела отклонённая операция. `null`, если в теле ответа другая ошибка.                                                      |
| `status`, `onStatus()`      | Общее состояние                                                                                                                                    |
| `onEvent()`, `metrics()`    | [Мониторинг](#monitoring)                                                                                                                          |
| `destroy()`                 | Освободить все ресурсы                                                                                                                             |

Промисы отклоняются с экземпляром `SynclithError`, у которого есть `code`: `network`, `timeout`, `protocol`,
`unauthorized`, `context_mismatch`, `load_failed`, `unavailable`, `server_behind`, `schema_mismatch`,
`invalid_data`, `storage`, `deactivated`.

## Vue {#vue}

```bash
npm install synclith @synclith/vue
```

```ts
import { createComposables } from '@synclith/vue';

export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
```

Composables привязаны к клиенту, поэтому имена и типы известны, а плагин не нужен. Они работают в компонентах,
хранилищах и навигационных хуках роутера. В компоненте подписки завершаются при его размонтировании.

```ts
const { data, isReady, freshness, refreshing, error, check, reload } = useDataset('countries');
```

Пока данных нет, используется запасное значение, поэтому `data` никогда не бывает `undefined`:

```ts
const { data: rates } = useDataset('tax-rates', []);
```

Несколько справочников сразу и общее состояние:

```ts
const { isReady, error, states } = useDatasets(['countries', 'tax-rates']);
const status = useSyncStatus(); // status.value.connection, .confirmed, .syncing …
```

Каждое свойство вычисляется отдельно. Компонент, который читает только `data`, не рендерится заново, когда
меняется `refreshing`.

Навигационный хук, который ждёт справочные данные:

```ts
router.beforeEach(async (to) => {
  if (to.meta.requiresReference) await reference.ready();
});
```

**На сервере** composables возвращают состояние до входа: данные принадлежат пользователю и живут в браузере. Там компонент,
который вызывает `useDataset`, начинает с того же состояния и показывает данные, как только пройдёт гидратацию, когда бы это ни
случилось. Хранилище Pinia, которое уже используется, не может сделать этого для компонентов, гидратируемых позже. Пусть они
вызывают `useDataset` сами. Если хранилище Pinia используется до
рендеринга, например в навигационном хуке, вызовите после запроса `disposePinia(pinia)`.

## Pinia и Vuex {#pinia-and-vuex}

**Новые хранилища Pinia** могут использовать composables напрямую:

```ts
export const useReferenceStore = defineStore('reference', () => {
  const { data: countries } = useDataset('countries', []);
  const byCode = computed(() => new Map(countries.value.map((c) => [c.code, c])));
  return { countries, byCode };
});
```

**Существующие хранилища** остаются как есть. `bindDatasets` заменяет только код, который их заполняет, поэтому
менять компоненты не нужно:

```ts
import { bindDatasets } from 'synclith';

bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []), // Vuex
  'tax-rates': (data) => (useTaxStore().rates = data ?? []), // Pinia
});
```

При выходе каждая функция вызывается ещё раз, с `undefined`. Поэтому в хранилищах не остаётся данных предыдущего
пользователя.

## React {#react}

```bash
npm install synclith @synclith/react
```

```tsx
import { createHooks } from '@synclith/react';

export const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(reference);
```

Хуки привязаны к клиенту, поэтому имена и типы известны, а провайдер не нужен. Поддерживаются React 18 и 19.

```tsx
function CountrySelect() {
  const { data: countries, isReady, error } = useDataset('countries', []);
  if (error && !isReady) return <p>Countries could not be loaded.</p>;
  return (
    <select disabled={!isReady}>
      {countries.map(({ code, name }) => (
        <option key={code}>{name}</option>
      ))}
    </select>
  );
}
```

| Хук                               | Возвращает                                                                                    | Рендерится заново, когда меняется |
| --------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------- |
| `useDataset(name, fallback?)`     | `data`, `isReady`, `status`, `freshness`, `refreshing`, `error`, `version`, `check`, `reload` | что угодно в этом справочнике     |
| `useDatasetData(name, fallback?)` | только данные                                                                                 | сами данные                       |
| `useDatasets(names)`              | `isReady`, `error` и `states` нескольких справочников                                         | что угодно в одном из них         |
| `useSyncStatus()`                 | общее состояние                                                                               | это состояние                     |

Запасное значение запоминается при первом рендере, поэтому `[]` не создаёт каждый раз новый массив. `check` и `reload` никогда не
меняются. Всё это можно указывать в зависимостях эффекта.

**Вход и выход** не относятся к компонентам. Вызывайте `activate()` и `deactivate()` там, где ваше приложение управляет сессией, а не
в эффекте.

**На сервере** хуки возвращают состояние до входа: данные принадлежат пользователю и живут в браузере. После гидратации появляются
данные из кеша. В Next.js модулю, который вызывает `createHooks`, нужна директива `'use client'`.

## Redux и Zustand {#redux-and-zustand}

Существующее хранилище остаётся как есть. `bindDatasets` заменяет только код, который его заполняет:

```tsx
import { bindDatasets } from 'synclith';

bindDatasets(reference, {
  countries: (data) => reduxStore.dispatch({ type: 'reference/countries', payload: data ?? [] }),
  'tax-rates': (data) => zustandStore.setState({ rates: data ?? [] }),
});
```

При выходе каждая функция вызывается ещё раз, с `undefined`.

## Другие фреймворки {#other-frameworks}

В пакетах для Vue и React нет собственной логики. Они связывают три функции ядра с реактивностью фреймворка, и то же самое можно
сделать для любого другого:

```ts
import { observeDataset, observeDatasets, observeStatus } from 'synclith';

const countries = observeDataset(reference, 'countries');
const stop = countries.subscribe(() => render(countries.get().data ?? []));
```

`get()` возвращает один и тот же объект, пока ничего не изменилось. `subscribe()` вызывает функцию после каждого изменения и возвращает
другую, которая отменяет подписку. `observeDatasets` объединяет несколько справочников, а `observeStatus` относится к клиенту в целом.

## Аутентификация {#authentication}

**Cookie** на том же origin не требуют настройки. Для другого origin задайте `credentials: 'include'`, а на
сервере `allowed_origins`, в Node.js `allowedOrigins`.

**Токены** передаются через колбэки, чтобы их можно было обновлять:

```ts
createSynclith<ReferenceData>({
  baseUrl: 'https://api.example.com/synclith',
  headers: () => ({ Authorization: `Bearer ${auth.accessToken}` }),
  channel: { token: () => auth.accessToken },
  datasets: { countries: {} },
});
```

Браузеры не умеют задавать заголовки для WebSocket. Поэтому токен отправляется в первом сообщении, а сервер
получает его в `authenticate_socket`, а в Node.js вторым аргументом `authenticate`.

## Если WebSocket у вас уже есть {#using-a-websocket-you-already-have}

```ts
import { createSynclith, externalChannel } from 'synclith';

const notifications = externalChannel();
const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  channel: notifications.channel,
  datasets: { countries: {} },
});

socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  if (message.synclith) notifications.push(message.synclith);
});
socket.addEventListener('close', () => notifications.down());
```

Вторая половина описана в руководствах по серверу для [Python](server.md#using-a-websocket-you-already-have) и
[Node.js](server-node.md#using-a-websocket-you-already-have). За
переподключение по-прежнему отвечает ваш код. После него сервер отправляет `ready`, и клиент навёрстывает
пропущенное.

## Как показать состояние синхронизации {#showing-the-state-of-synchronization}

```ts
const status = useSyncStatus();
const label = computed(() => {
  if (status.value.suspended) return 'Signed out';
  if (status.value.syncing) return 'Updating';
  if (status.value.confirmed) return 'Up to date';
  return 'Not verified';
});
```

`status.value.connection` принимает значения `connected`, `connecting`, `waiting` (соединение потеряно, будет
новая попытка), `refused` или `off`. `status.value.storage` равно `memory`, если между загрузками страницы ничего
нельзя сохранить.

## Мониторинг {#monitoring}

`client.metrics()` возвращает счётчики с момента создания клиента:

| Счётчик                                         | Описание                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `requests`, `failedRequests`, `checkedDatasets` | Запросы и версии, которые в них сравнивались                                                |
| `cacheHits`, `cacheMisses`, `cacheHitRate`      | Справочники, которые нашлись в хранилище при первом обращении, не нашлись, и доля найденных |
| `initialLoads`, `updates`                       | Справочники, загруженные впервые, и заменённые                                              |
| `adoptedFromTabs`                               | Справочники, взятые у других вкладок вместо загрузки                                        |
| `notifications`, `redundantNotifications`       | Полученные уведомления и те из них, что не потребовали действий                             |
| `missedUpdates`                                 | Изменения, найденные при сравнении версий, о которых не было уведомлений                    |
| `reconnects`, `discardedResponses`, `errors`    |                                                                                             |
| `lastHydrationMs`, `lastReadyMs`, `lastSyncMs`  | Длительности                                                                                |

`client.onEvent()` сообщает обо всём по мере того, как это происходит. Передавайте дальше то, что вам нужно:

```ts
reference.onEvent((event) => {
  if (event.type === 'ready') analytics.timing('reference_ready', event.durationMs);
  if (event.type === 'updated' && event.missed) analytics.count('reference_missed_update');
  if (event.type === 'error') Sentry.captureException(event.error);
});
```

События содержат имена, версии и длительности, но никогда не содержат данных. Все они описаны типом
`SynclithEvent`.

Если `missedUpdates` продолжает расти, пока пользователи подключены, значит, уведомления не доходят. Обычно
виноват прокси, который не пропускает WebSocket.

## Поддержка браузеров {#browser-support}

Chrome и Edge 116, Firefox 124, Safari 17.4 или новее. Ограничение связано с `AbortSignal.any()`. Если нужны более
старые версии, добавьте полифил. Web Locks, BroadcastChannel и IndexedDB во время работы необязательны.

Каждое изменение проверяется в текущих версиях Chromium, Firefox и WebKit, движка Safari.
