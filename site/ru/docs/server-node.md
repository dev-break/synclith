# Руководство по серверу для Node.js {#server-guide-for-nodejs}

`@synclith/server` делает для Node.js то же, что [библиотека на Python](server.md) для Python. Обе говорят на одном
[протоколе](protocol.md), умеют одно и то же и могут даже работать с общей базой данных. Здесь описано, как пользоваться ею в
TypeScript или JavaScript. Идеи, на которых она построена, объясняют страницы [Согласованность](consistency.md) и [Безопасность](security.md).

- [Быстрый старт](#quick-start)
- [Справочники](#datasets)
- [Хранилища версий](#version-stores)
- [Как обнаруживаются изменения](#detecting-changes)
- [Права доступа](#permissions)
- [Критичные операции](#critical-operations)
- [Фреймворки](#frameworks)
- [WebSocket](#websockets)
- [Если WebSocket у вас уже есть](#using-a-websocket-you-already-have)
- [Вместе с Python](#together-with-python)
- [Несколько серверных процессов](#several-server-processes)
- [Мониторинг](#monitoring)
- [Параметры](#options)

## Быстрый старт {#quick-start}

```bash
npm install @synclith/server ws pg
```

```ts
import { createSynclithServer } from '@synclith/server';
import { createNodeHandler } from '@synclith/server/node';
import { PostgresVersionStore } from '@synclith/server/postgres';
import { attachWebSocket } from '@synclith/server/ws';
import express from 'express';
import type { IncomingMessage } from 'node:http';
import pg from 'pg';

interface User {
  id: number;
  orgId: number;
}
declare function userFromCookie(cookie: string | undefined): Promise<User | null>;

const pool = new pg.Pool({ query_timeout: 10_000 });
pool.on('error', (error) => console.error(error)); // a lost connection would end the process
const store = new PostgresVersionStore(pool);
await store.createTables();

const sync = createSynclithServer({
  store,
  identify: (user: User) => `${user.orgId}:${user.id}`,
  secret: process.env['SYNCLITH_SECRET']!,
});

sync.dataset('countries', async () => {
  const { rows } = await pool.query('SELECT code, name FROM countries ORDER BY name');
  return rows;
});

const authenticate = (request: IncomingMessage) => userFromCookie(request.headers.cookie);

const app = express();
app.use('/api/synclith', createNodeHandler(sync, { authenticate }));

const server = app.listen(8000);
attachWebSocket(server, sync, { basePath: '/api/synclith', authenticate });
```

Возвращайте `sync.contextKey(user)` там, где ваше приложение описывает вошедшего пользователя. Клиент передаёт это значение в
`activate()`.

Нужен Node.js 20.19 или новее. Зависимостей у пакета нет. `ws` нужен для WebSocket, `pg` для PostgreSQL.

## Справочники {#datasets}

```ts
sync.dataset('price-lists', {
  schema: 2, // structure of the data
  partition: (user) => user.orgId, // versioned separately per organization
  scope: (user) => user.role, // content depends on the role
  access: (user) => user.canSeePrices, // otherwise the dataset does not exist
  load: ({ partition, scope }) => loadPriceLists(Number(partition), scope),
});
```

Загрузчик возвращает всё, что можно записать в JSON, или промис с таким значением. `NaN`, `Map` и другие значения, которые JSON
незаметно изменил бы, не принимаются. Если данные одинаковы для всех, достаточно одной функции.

**Что куда относится?**

| Данные                                       | Используйте                                              |
| -------------------------------------------- | -------------------------------------------------------- |
| одинаковы для всех                           | ничего                                                   |
| принадлежат тенанту                          | `partition`. Изменение затрагивает только этого тенанта. |
| зависят от роли, языка, набора прав          | `scope`. Любое значение JSON или `Set`.                  |
| свои у каждого пользователя                  | `scope: (user) => user.id` или не кешируйте их вовсе     |
| не должны быть видны некоторым пользователям | `access`                                                 |

Загрузчики получают раздел и область доступа и никогда не получают пользователя. [Почему](security.md#loaders-cannot-leak-between-users)
`partition`, `scope` и `access` не могут быть асинхронными. Всё, что им нужно, загружайте в `authenticate`.

## Хранилища версий {#version-stores}

**`PostgresVersionStore`** хранит ревизии в двух небольших таблицах рядом с вашими данными. Создайте их с помощью
`await store.createTables()`, который не трогает уже существующие, или добавьте в миграцию команды, которые возвращает `postgresTables()`.

**`SqliteVersionStore`** делает то же для `node:sqlite` и `better-sqlite3`:

```ts
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('app.db');
db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
const store = new SqliteVersionStore(db);
store.createTables();
```

**`MemoryVersionStore`** используется по умолчанию. Он подходит для данных, которые живут в коде или конфигурации одного процесса.
Каждый перезапуск начинает новую эпоху, поэтому клиенты один раз загружают всё заново.

Для другой базы данных реализуйте `VersionStore`. Четыре метода обязательны, остальные нет.

## Как обнаруживаются изменения {#detecting-changes}

### Явно {#explicitly}

Меняйте данные и их версию в одной транзакции:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
  await sync.bump('countries', { tx });
});
```

`sync.transaction()` фиксирует транзакцию или откатывает её, если функция выбросила ошибку, и сразу после фиксации сообщает об
изменении. Если вы управляете транзакциями сами, передайте клиент, на котором они выполняются:

```ts
await client.query('BEGIN');
await client.query('DELETE FROM countries WHERE code = $1', [code]);
await sync.bump('countries', { tx: client });
await client.query('COMMIT');
sync.nudge(); // optional, otherwise the change is found within a second
```

`sync.bump('departments', { partition: 42, tx })` изменяет один раздел, без `partition` или с `null` изменяются все. Вне транзакции `bump()`
выбрасывает ошибку: если версия станет видна раньше данных, клиенты сохранят старые данные.

С SQLite всё синхронно, в том числе функция, которую вы передаёте в `transaction()`:

```ts
sync.transaction((tx) => {
  tx.prepare('UPDATE countries SET name = ? WHERE code = ?').run(name, code);
  sync.bump('countries', { tx });
});
```

Если вы сами пишете `BEGIN` и `COMMIT`, ничего не ждите между ними. Загрузчики на том же соединении увидели бы то, что ещё не
зафиксировано.

### С ORM {#with-an-orm}

`tx` может быть чем угодно, у чего есть метод `query(text, values)`, который выполняет команду PostgreSQL внутри транзакции и
возвращает строки. У `EntityManager` в TypeORM он есть. Для остальных хватит функции в одну строку, вот пример для Prisma:

```ts
await prisma.$transaction(async (transaction) => {
  await transaction.country.update({ where: { code }, data: { name } });
  await sync.bump('countries', {
    tx: { query: (text, values = []) => transaction.$queryRawUnsafe(text, ...values) },
  });
});
```

Наши тесты охватывают только `pg`.

### С помощью триггеров {#with-triggers}

Аналога `track()` из библиотеки на Python нет, потому что нет ORM, которой пользуются все. Триггеры делают то же самое для любой из
них, а заодно замечают изменения от других сервисов, скриптов и людей:

```ts
import { postgresTriggers } from '@synclith/server/postgres';

for (const statement of postgresTriggers({
  table: 'departments',
  dataset: 'departments',
  partitionColumn: 'org_id',
})) {
  await pool.query(statement);
}
```

Добавьте эти команды в миграцию. Триггеры срабатывают один раз на команду SQL, а не на каждую строку. Для одной таблицы используйте
либо триггеры, либо `bump()`.

### Как найти изменения, о которых никто не сообщил {#finding-changes-nobody-has-reported}

Если изменить данные в обход всего этого, версия останется прежней. Старые данные остаются у клиентов и в памяти сервера, и
`requireCurrent()` их принимает. Такие изменения находит аудит. Он снова вызывает загрузчики и сравнивает результат с тем, что этот
процесс отдавал под той же версией:

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  auditIntervalMs: 600_000,
});
```

Пока клиенты подключены по WebSocket, всё, что лежит в памяти, проверяется каждые десять минут. Для всего, что изменилось без новой
версии, аудит увеличивает `unreported_changes` и вызывает `onError`, и так каждый раз, пока новая версия не появится. Выясните, кто пишет
в таблицу, и добавьте туда `bump()` или триггер.

С `auditRepair: true` аудит сам создаёт недостающую версию, и клиенты заменяют свои копии. Это страховка, а не способ обнаруживать
изменения: до следующего аудита все работают с устаревшими данными.

В тесте вызовите аудит сами. Так видно, сообщает ли о своих изменениях импорт, скрипт или инструмент администратора:

```ts
import assert from 'node:assert/strict';

await sync.fetch(user, 'countries'); // now there is something to compare with
await runNightlyImport();
assert.deepEqual(await sync.audit(), []);
```

Что нужно знать об аудите:

- Он охватывает то, что этот процесс держит в памяти. Изменение, сделанное до того, как процесс отдал справочник, или прямо перед
  перезапуском, останется незамеченным. `payloadCacheSize` не может быть 0.
- Для одних и тех же данных загрузчик должен возвращать одно и то же, поэтому сортируйте строки в SQL-запросе. Если отличается только порядок или
  через секунду результат уже другой, аудит не может сделать вывод и увеличивает `audits_inconclusive`.
- То, что меняется со временем, но медленнее, например текущая дата, выглядит как изменение, о котором никто не сообщил. Не включайте
  такое в данные.
- Регулярный аудит вызывает загрузчики вне запросов, по очереди, для каждого справочника, раздела и области доступа в памяти.
  Загрузчику должно хватать того, что он получает в `view`. Того, что middleware хранит в другом месте, например текущего тенанта, там
  нет.
- Загрузчик, который работает дольше минуты, считается сбойным, и аудит пропускает его, пока он не вернёт результат. Пока не вернулись
  два таких загрузчика, аудит не вызывает и остальные, а завершается ошибкой, в том числе `audit()`. Поэтому источник, который перестал отвечать, занимает самое большее несколько
  соединений.
- `audit()` возвращает то, что точно изменилось. Сбои загрузчиков и проверки без результата в список не входят, они попадают в
  `onError` и в счётчики.
- Чтобы исправлять найденное, вашему собственному хранилищу версий нужен метод `bumpAlone()`.

## Права доступа {#permissions}

Права проверяются при каждом запросе. Чтобы изменение сразу подействовало на открытых страницах, сообщите о нём в той же транзакции:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE users SET role = $1 WHERE id = $2', ['auditor', user.id]);
  await sync.accessChanged(sync.identity(user), { tx });
});
```

## Критичные операции {#critical-operations}

```ts
import { StaleReferenceError } from '@synclith/server';

app.post('/api/invoices', async (request, response) => {
  await sync.transaction(async (tx) => {
    await sync.requireCurrent(user, request.body.versions, { datasets: ['tax-rates'], tx });
    // Read the rate, calculate, insert the invoice.
  });
  response.sendStatus(201);
});

app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
  if (error instanceof StaleReferenceError) response.status(error.status).json(error.toJSON());
  else next(error);
});
```

Вызывайте её первой в транзакции и перечисляйте всё, от чего зависит операция. Она выбрасывает ошибку, если версии нет, если версия
устарела или если пользователь лишился доступа. До конца транзакции версии измениться не могут.

Не меняйте справочник в той же транзакции, которая его проверила. Две такие транзакции одновременно ждали бы друг друга, и PostgreSQL
отменил бы одну из них.

## Фреймворки {#frameworks}

Сама библиотека не знает ни одного фреймворка. Со всеми её связывают небольшие адаптеры.

**Express, NestJS, Connect, `node:http`:** `createNodeHandler` из `@synclith/server/node`. Если тело запроса уже прочитал
`express.json()`, это не помешает. В NestJS вызовите `app.use('/api/synclith', handler)` в `main.ts`.

**Hono, Next.js, Bun, Deno:** `createFetchHandler` из `@synclith/server/fetch` принимает `Request` и возвращает `Response`:

```ts
import { createFetchHandler } from '@synclith/server/fetch';
import { Hono } from 'hono';

const app = new Hono();
const handler = createFetchHandler(sync, {
  basePath: '/api/synclith',
  authenticate: (request) => userFromCookie(request.headers.get('cookie') ?? undefined),
});
app.all('/api/synclith/*', (c) => handler(c.req.raw));
```

**Fastify:** `createFastifyPlugin` из `@synclith/server/fastify` добавляет все адреса сразу, включая WebSocket. Для WebSocket нужен
`@fastify/websocket`, зарегистрированный раньше:

```ts
import websocket from '@fastify/websocket';
import { createFastifyPlugin } from '@synclith/server/fastify';
import fastify from 'fastify';

const app = fastify();
await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
await app.register(
  createFastifyPlugin(sync, {
    authenticate: (request) => userFromCookie(request.headers.cookie),
  }),
  { prefix: '/api/synclith' },
);
```

Хуки вашего приложения выполняются до `authenticate`, поэтому с `@fastify/cookie` в нём доступны `request.cookies`. Важно знать две
вещи:

- Пока WebSocket открыт, `authenticate` вызывается снова и снова с тем запросом, который его открыл. Каждый раз ищите пользователя
  заново. Если возвращать то, что хук сохранил однажды, например `request.user`, вышедший пользователь останется подключён.
- Без `maxPayload` плагин `@fastify/websocket` принимает сообщения до 100 МБ, причём от кого угодно.

Чтобы обойтись без WebSocket, передайте `webSocket: false` и не подключайте `@fastify/websocket`.

**Всё остальное:** `createProtocolHandler` работает с обычными значениями. `authenticate` получает то, что вы передадите вторым
аргументом:

```ts
import { createProtocolHandler } from '@synclith/server';

interface Incoming {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

const answer = createProtocolHandler(sync, {
  basePath: '/api/synclith',
  authenticate: (request: Incoming) => userFromCookie(request.headers['cookie']),
});

export async function handle(request: Incoming) {
  const { status, headers, body } = await answer(
    {
      method: request.method,
      path: request.url,
      header: (name) => request.headers[name],
      json: () => request.body,
    },
    request,
  );
  return { status, headers, body }; // the way your framework wants it
}
```

`authenticate` возвращает пользователя или `null`, если вход не выполнен. Ошибка со статусом 401 или 403 означает то же самое. Обо всех
остальных ошибках сообщается в `onError`, а клиент получает статус 500 без подробностей. Ответы хорошо сжимаются. Поручите это прокси.

## WebSocket {#websockets}

`attachWebSocket` принимает соединения на `<basePath>/events`. Middleware вашего фреймворка их не видит, поэтому `authenticate` должен
обходиться заголовками запроса. Плагину для Fastify всё это не нужно: он сам принимает соединения, хуки видят их как
любой другой запрос, а параметры вроде `allowedOrigins` те же. Если пользователи аутентифицируются заголовком, используйте вместо него токен из первого сообщения,
потому что браузеры не умеют задавать заголовки для WebSocket:

```ts
const detach = attachWebSocket(server, sync, {
  basePath: '/api/synclith',
  authenticate: (_request, token) => userFromToken(token),
  allowedOrigins: ['https://app.example.com'],
});

process.on('SIGTERM', () => {
  detach(); // clients connect to the next process
  server.close();
});
```

По умолчанию подключаться могут только страницы с того origin, на котором работает приложение. Прокси должен передавать исходный
`Host`. [Почему](security.md#websocket)

`serveWebSocket` из того же модуля принимает уже установленное соединение, например от вашего собственного `WebSocketServer`. Для сокетов, созданных не библиотекой `ws`, в `@synclith/server` есть `openSocketSession`.

**На сервере уже есть другие WebSocket?** Тогда вместо `attachWebSocket` используйте один из этих двух способов. Node.js спрашивает о
каждом соединении каждую библиотеку, и многие из них отвечают и на чужие адреса. Два ответа на одно соединение ломают его или завершают
процесс.

Без WebSocket всё тоже работает. Задайте в клиенте `channel: false`, и он будет опрашивать сервер.

## Если WebSocket у вас уже есть {#using-a-websocket-you-already-have}

```ts
const connection = sync.connect(
  user,
  (message) => socket.send(JSON.stringify({ synclith: message })),
  { reauthenticate: () => userFromCookie(request.headers.cookie) },
);
socket.on('close', () => connection.close());
// Without notifications, the client must not believe that it is connected.
void connection.closed.then((reason) => socket.close(reason === 'revoked' ? 4401 : 1011));
```

Первым приходит сообщение `ready`, после него только изменения. Вторая половина описана в
[руководстве по клиенту](client.md#using-a-websocket-you-already-have).

## Вместе с Python {#together-with-python}

Серверы на обоих языках могут использовать одну базу данных и обслуживать одних и тех же клиентов, например пока приложение переезжает
с одного на другой. Для этого нужны

- одинаковый `secret`,
- одинаковые имена, `schema`, `partition` и `scope` у каждого справочника и одинаковый `identify`,
- загрузчики, которые возвращают одни и те же данные.

Тогда об изменении, зафиксированном одним, сообщит и другой, а клиенты не заметят, с кем из них говорят. Тесты проверяют это на
PostgreSQL и SQLite.

## Несколько серверных процессов {#several-server-processes}

Все процессы используют одну базу данных и одинаковый `secret`. Пока к процессу подключены клиенты, он раз в секунду (`pollIntervalMs`)
заглядывает в таблицу версий. Поэтому об изменениях, сделанных другим процессом, клиенты узнают примерно в пределах секунды.

### Сигналы PostgreSQL {#signals-of-postgresql}

С PostgreSQL процессы могут сообщать друг другу об изменении сразу:

```ts
const store = new PostgresVersionStore(pool, { notify: true });
```

Тогда транзакция, которая меняет версию, сообщает об этом через `NOTIFY`, а каждый процесс, к которому подключены клиенты, слушает. В
[нашем замере](benchmarks.md#between-processes) это занимает несколько миллисекунд вместо половины секунды. Опрос таблицы продолжается и
находит то, что не удалось услышать. Его можно сделать реже, например с `pollIntervalMs: 30_000`, но только когда сигналы посылают уже все процессы и триггеры. До этого изменения без
сигнала ждут следующего опроса. Потом столько ждать придётся, только если сигнал потерялся.

- Параметр нужен всем процессам, в том числе тем, которые только пишут. Передайте его и в
  [`postgresTriggers()`](#with-triggers), через `store: { notify: true }`, и создайте триггеры заново.
- Пока подключены клиенты, слушатель занимает одно соединение пула для каждого хранилища, поэтому предусмотрите ещё одно. Пул
  с `max: 1` не подойдёт, хранилище его отклонит. Соединение должно идти к PostgreSQL напрямую или через пулер в режиме сессий. PgBouncer в режиме транзакций теряет
  сигналы. Synclith это замечает, сообщает и увеличивает `listen_failures`.
- `pool.end()` ждёт, пока это соединение освободится. При остановке сначала закройте соединения WebSocket.
- В транзакциях с двухфазной фиксацией PostgreSQL не разрешает `NOTIFY`. С этим параметром такая транзакция завершится ошибкой на
  `PREPARE TRANSACTION`, если она меняет версию, в том числе через триггер.
- Транзакции с `NOTIFY` PostgreSQL фиксирует по очереди во всей базе данных. Справочные данные меняются слишком редко, чтобы это было
  заметно. Для [триггеров](#with-triggers) на таблицах, в которые пишут постоянно, это уже важно.
- Дополнительные права пользователю базы данных не нужны.
- Сигнал не говорит, что именно изменилось. Послать его может любой, кто имеет доступ к базе данных, но вызовет он только обращение к
  таблице версий.

С другой базой данных или собственной системой обмена сообщениями вызывайте `sync.nudge()`, когда она сообщает об изменении.

## Мониторинг {#monitoring}

`sync.metrics.snapshot()` возвращает счётчики этого процесса, а `onEvent` сообщает о них по одному. Имена
[те же, что и в Python](server.md#monitoring).

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  onEvent: (name, { amount }) => events.labels(name).inc(amount),
  onError: (error, message) => logger.error({ error }, message),
});
```

`onError` получает ошибки, результата которых никто не ждёт, например сбой загрузчика. По умолчанию они попадают в `console.error`.
`sync.connections.length` показывает, сколько клиентов подключено прямо сейчас.

## Параметры {#options}

| Параметр                   | По умолчанию    | Описание                                                                                                                     |
| -------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `store`                    | память          | Где хранятся ревизии                                                                                                         |
| `identify`                 | обязателен      | Постоянный идентификатор пользователя, включая тенанта                                                                       |
| `secret`                   |                 | Ключ для дайджестов, которые видят браузеры. Задайте его.                                                                    |
| `payloadCacheSize`         | 256             | Сколько сериализованных справочников держать в памяти. Ключом служит версия, поэтому новая версия всегда загружается заново. |
| `maxConcurrentLoads`       | 8               | Сколько загрузчиков работает одновременно. Меньше, чем соединений в вашем пуле.                                              |
| `pollIntervalMs`           | 1000            | Как часто проверяется таблица версий                                                                                         |
| `heartbeatIntervalMs`      | 20 000          | Как часто отправляются сообщения в простаивающие соединения                                                                  |
| `reauthenticateIntervalMs` | 60 000          | Через сколько снова проверяются учётные данные соединения                                                                    |
| `auditIntervalMs`          | 0               | Время между [аудитами](#finding-changes-nobody-has-reported), пока клиенты подключены. 0 отключает их.                       |
| `auditRepair`              | `false`         | Такой аудит создаёт новую версию для того, что нашёл. Если вызываете его сами: `audit({ repair: true })`                     |
| `onEvent`                  |                 | Получает каждую метрику                                                                                                      |
| `onError`                  | `console.error` | Получает ошибки, которых никто не ждёт                                                                                       |

**После восстановления базы данных из резервной копии** вызовите `await sync.rotateEpoch()`. Иначе ревизии повторятся с другим
содержимым, и клиенты этого не заметят.
