# Node.js үшін сервер нұсқаулығы {#server-guide-for-nodejs}

`@synclith/server` Node.js үшін [Python кітапханасы](server.md) Python үшін істейтінді істейді. Екеуі де бір
[протоколда](protocol.md) сөйлейді, мүмкіндіктері бірдей, тіпті ортақ дерекқормен жұмыс істей алады. Бұл бетте оны TypeScript немесе
JavaScript тілінде қалай қолдану керегі түсіндіріледі. Негізіндегі идеялар [Келісімділік](consistency.md) және [Қауіпсіздік](security.md) беттерінде.

- [Жылдам бастау](#quick-start)
- [Анықтамалықтар](#datasets)
- [Нұсқалар қоймасы](#version-stores)
- [Өзгерістерді анықтау](#detecting-changes)
- [Рұқсаттар](#permissions)
- [Маңызды операциялар](#critical-operations)
- [Фреймворктер](#frameworks)
- [WebSocket](#websockets)
- [Өзіңізде бар WebSocket-ті пайдалану](#using-a-websocket-you-already-have)
- [Python-мен бірге](#together-with-python)
- [Бірнеше сервер процесі](#several-server-processes)
- [Мониторинг](#monitoring)
- [Опциялар](#options)

## Жылдам бастау {#quick-start}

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

Қолданбаңыз жүйеге кірген пайдаланушыны сипаттайтын жерде `sync.contextKey(user)` мәнін қайтарыңыз. Клиент оны `activate()`
функциясына береді.

Node.js 20.19 немесе одан кейінгі нұсқасы қажет. Пакеттің тәуелділіктері жоқ. `ws` WebSocket үшін, `pg` PostgreSQL үшін керек.

## Анықтамалықтар {#datasets}

```ts
sync.dataset('price-lists', {
  schema: 2, // structure of the data
  partition: (user) => user.orgId, // versioned separately per organization
  scope: (user) => user.role, // content depends on the role
  access: (user) => user.canSeePrices, // otherwise the dataset does not exist
  load: ({ partition, scope }) => loadPriceLists(Number(partition), scope),
});
```

Жүктегіш JSON түрінде жазуға болатын кез келген мәнді немесе оның промисін қайтарады. `NaN`, `Map` және JSON білдіртпей өзгертіп
жіберетін басқа мәндер қабылданбайды. Деректер барлығына бірдей болса, бір функцияның өзі жеткілікті.

**Нені қайда көрсету керек?**

| Деректер                                       | Не қолдану керек                                          |
| ---------------------------------------------- | --------------------------------------------------------- |
| барлығына бірдей                               | ештеңе                                                    |
| тенантқа тиесілі                               | `partition`. Өзгеріс тек сол тенантқа әсер етеді.         |
| рөлге, тілге, рұқсаттар жиынына қарай өзгереді | `scope`. Кез келген JSON мәні немесе `Set`.               |
| әр пайдаланушыда әртүрлі                       | `scope: (user) => user.id` немесе оларды мүлде кэштемеңіз |
| кейбір пайдаланушыларға көрінбеуі керек        | `access`                                                  |

Жүктегіштер бөлім мен қолжетімділік аясын алады, ал пайдаланушыны ешқашан алмайды. [Неліктен](security.md#loaders-cannot-leak-between-users)
`partition`, `scope` және `access` асинхронды болмауы керек. Оларға қажеттінің бәрін `authenticate` ішінде жүктеңіз.

## Нұсқалар қоймасы {#version-stores}

**`PostgresVersionStore`** ревизияларды деректеріңіздің жанындағы екі шағын кестеде сақтайды. Оларды `await store.createTables()`
арқылы жасаңыз, ол бұрыннан барына тиіспейді, немесе `postgresTables()` қайтаратын командаларды миграцияға қосыңыз.

**`SqliteVersionStore`** дәл соны `node:sqlite` және `better-sqlite3` үшін істейді:

```ts
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('app.db');
db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
const store = new SqliteVersionStore(db);
store.createTables();
```

**`MemoryVersionStore`** әдепкі бойынша қолданылады. Ол жалғыз процестің кодында немесе конфигурациясында тұратын деректерге жарайды.
Әр қайта іске қосу жаңа эпоханы бастайды, сондықтан клиенттер бәрін бір рет жүктеп алады.

Басқа дерекқор үшін `VersionStore` интерфейсін іске асырыңыз. Төрт әдіс міндетті, қалғандары қалауыңызша.

## Өзгерістерді анықтау {#detecting-changes}

### Айқын түрде {#explicitly}

Деректер мен олардың нұсқасын бір транзакцияда өзгертіңіз:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE countries SET name = $1 WHERE code = $2', [name, code]);
  await sync.bump('countries', { tx });
});
```

`sync.transaction()` транзакцияны бекітеді, ал функция қате шығарса, кері қайтарады және бекітілген бойда өзгерісті хабарлайды.
Транзакцияларды өзіңіз басқарсаңыз, олар орындалатын клиентті беріңіз:

```ts
await client.query('BEGIN');
await client.query('DELETE FROM countries WHERE code = $1', [code]);
await sync.bump('countries', { tx: client });
await client.query('COMMIT');
sync.nudge(); // optional, otherwise the change is found within a second
```

`sync.bump('departments', { partition: 42, tx })` бір бөлімді өзгертеді, ал `partition` көрсетілмесе немесе `null` болса, барлығын. Транзакциядан тыс
`bump()` қате шығарады: нұсқа деректерден бұрын көрінсе, клиенттер ескі деректерді сақтап қалар еді.

SQLite-пен бәрі синхронды, `transaction()` функциясына берілетін функция да:

```ts
sync.transaction((tx) => {
  tx.prepare('UPDATE countries SET name = ? WHERE code = ?').run(name, code);
  sync.bump('countries', { tx });
});
```

`BEGIN` мен `COMMIT` командаларын өзіңіз жазсаңыз, олардың арасында ештеңе күтпеңіз. Сол қосылымдағы жүктегіштер әлі бекітілмеген
деректерді көріп қояр еді.

### ORM арқылы {#with-an-orm}

`tx` ретінде транзакция ішінде PostgreSQL командасын орындап, жолдарын қайтаратын `query(text, values)` әдісі бар кез келген нысан
жарайды. TypeORM-дегі `EntityManager` нысанында ол бар. Басқалары үшін бір жолдық функция жеткілікті, міне, Prisma мысалы:

```ts
await prisma.$transaction(async (transaction) => {
  await transaction.country.update({ where: { code }, data: { name } });
  await sync.bump('countries', {
    tx: { query: (text, values = []) => transaction.$queryRawUnsafe(text, ...values) },
  });
});
```

Біздің тесттер тек `pg` пакетін қамтиды.

### Триггерлер арқылы {#with-triggers}

Python кітапханасындағы `track()` функциясының баламасы жоқ, өйткені барлығы қолданатын ORM жоқ. Триггерлер соны олардың кез келгені
үшін істейді, сонымен бірге басқа сервистердің, скрипттердің және адамдардың өзгерістерін де байқайды:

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

Бұл командаларды миграцияға қосыңыз. Триггерлер әр жолға емес, әр SQL командасына бір рет іске қосылады. Бір кесте үшін не
триггерлерді, не `bump()` функциясын қолданыңыз.

### Ешкім хабарламаған өзгерістерді табу {#finding-changes-nobody-has-reported}

Деректер осының бәрін айналып өтіп өзгертілсе, нұсқа бұрынғы күйінде қалады. Ескі деректер клиенттерде де, сервердің жадында да сақталады,
ал `requireCurrent()` оларды қабылдайды. Мұндай өзгерістерді аудит табады. Ол жүктегіштерді қайта шақырып, нәтижені осы процесс дәл сол
нұсқамен бұрын берген деректермен салыстырады:

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  auditIntervalMs: 600_000,
});
```

Клиенттер WebSocket арқылы қосылып тұрғанда жадтағының бәрі әр он минут сайын тексеріледі. Жаңа нұсқасыз өзгергеннің бәрі үшін аудит
`unreported_changes` есептегішін арттырып, `onError` шақырады, жаңа нұсқа пайда болғанша мұны әр жолы қайталайды. Кестеге кім жазатынын анықтап,
сол жерге `bump()` немесе триггер қосыңыз.

`auditRepair: true` болса, аудит жетіспейтін нұсқаны өзі жасайды, клиенттер көшірмелерін ауыстырады. Бұл — өзгерістерді анықтау тәсілі
емес, сақтандыру: келесі аудитке дейін бәрі ескірген деректермен жұмыс істейді.

Тестте аудитті өзіңіз шақырыңыз. Импорт, скрипт немесе әкімші құралы өз өзгерістерін хабарлай ма, осыдан көрінеді:

```ts
import assert from 'node:assert/strict';

await sync.fetch(user, 'countries'); // now there is something to compare with
await runNightlyImport();
assert.deepEqual(await sync.audit(), []);
```

Аудит туралы білу керек жайттар:

- Ол осы процестің жадында тұрғанды ғана қамтиды. Процесс анықтамалықты әлі бермей тұрғанда немесе қайта іске қосылар алдында жасалған
  өзгеріс байқалмай қалады. `payloadCacheSize` 0 болмауы тиіс.
- Деректер бірдей болса, жүктегіш те бірдей нәтиже қайтаруы керек, сондықтан жолдарды SQL сұрауында сұрыптаңыз. Тек реті өзгеше болса немесе бір
  секундтан кейін нәтиже басқаша болса, аудит қорытынды жасай алмай, `audits_inconclusive` есептегішін арттырады.
- Уақытқа қарай, бірақ баяуырақ өзгеретін мән, мысалы, ағымдағы күн, ешкім хабарламаған өзгеріс болып көрінеді. Оны деректерге қоспаңыз.
- Тұрақты аудит жүктегіштерді сұраныстардан тыс, жадтағы әр анықтамалық, бөлім және қолжетімділік аясы үшін бірінен соң бірін шақырады.
  Жүктегішке `view` ішінде келетін мән жеткілікті болуы керек. Middleware басқа жерде сақтайтын нәрсе, мысалы, ағымдағы тенант, ол жерде
  болмайды.
- Бір минуттан ұзақ жұмыс істейтін жүктегіш сәтсіз деп саналады, ал аудит оны нәтиже қайтарғанша өткізіп жібереді. Осындай екі жүктегіш
  қайтпай тұрғанда аудит қалғандарын да шақырмай, қатемен аяқталады, `audit()` те солай. Сондықтан жауап бермей қалған дереккөз ең көбі бірнеше қосылымды ғана алады.
- `audit()` анық өзгергенді қайтарады. Жүктегіштердің сәтсіздіктері мен нәтижесіз тексерулер тізімге кірмейді, олар `onError` ішіне және
  есептегіштерге түседі.
- Табылғанды түзету үшін өзіңіз жазған нұсқалар қоймасына `bumpAlone()` әдісі керек.

## Рұқсаттар {#permissions}

Рұқсаттар әр сұраныста тексеріледі. Өзгеріс ашық беттерде бірден күшіне енуі үшін, ол туралы сол транзакцияда хабарлаңыз:

```ts
await sync.transaction(async (tx) => {
  await tx.query('UPDATE users SET role = $1 WHERE id = $2', ['auditor', user.id]);
  await sync.accessChanged(sync.identity(user), { tx });
});
```

## Маңызды операциялар {#critical-operations}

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

Оны транзакцияда бірінші болып шақырыңыз және операция тәуелді болатынның бәрін тізіп шығыңыз. Нұсқа болмаса, ескірсе немесе
пайдаланушы қолжетімділіктен айырылса, ол қате шығарады. Транзакция аяқталғанша нұсқалар өзгере алмайды.

Анықтамалықты оны тексерген транзакцияның ішінде өзгертпеңіз. Ондай екі транзакция бір мезгілде бірін-бірі күтіп қалар еді де,
PostgreSQL олардың бірін тоқтатар еді.

## Фреймворктер {#frameworks}

Кітапхананың өзі ешқандай фреймворкті білмейді. Оны барлығымен шағын адаптерлер байланыстырады.

**Express, NestJS, Connect, `node:http`:** `@synclith/server/node` модуліндегі `createNodeHandler`. Сұраныс денесін `express.json()`
бұрын оқып қойса да, кедергі болмайды. NestJS-те `main.ts` ішінде `app.use('/api/synclith', handler)` шақырыңыз.

**Hono, Next.js, Bun, Deno:** `@synclith/server/fetch` модуліндегі `createFetchHandler` `Request` қабылдап, `Response` қайтарады:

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

**Fastify:** `@synclith/server/fastify` модуліндегі `createFastifyPlugin` барлық мекенжайды, соның ішінде WebSocket-ті де бірден
қосады. Ол үшін алдымен `@fastify/websocket` тіркелуі керек:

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

Қолданбаңыздың хуктары `authenticate` алдында орындалады, сондықтан `@fastify/cookie` қолдансаңыз, `request.cookies` дайын тұрады.
Екі нәрсені білген жөн:

- WebSocket ашық тұрғанда `authenticate` оны ашқан сұраныспен қайта-қайта шақырылады. Пайдаланушыны әр жолы қайта іздеңіз. Хук бір
  рет сақтаған мәнді, мысалы `request.user`, қайтарсаңыз, жүйеден шыққан пайдаланушы қосылып тұра береді.
- `maxPayload` болмаса, `@fastify/websocket` кез келген адамнан 100 МБ-қа дейінгі хабарламаларды қабылдайды.

WebSocket-сіз жұмыс істеу үшін `webSocket: false` беріп, `@fastify/websocket` плагинін қоспаңыз.

**Қалғанының бәрі:** `createProtocolHandler` қарапайым мәндермен жұмыс істейді. `authenticate` екінші аргумент ретінде бергеніңізді
алады:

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

`authenticate` пайдаланушыны қайтарады, ал ешкім жүйеге кірмесе, `null` қайтарады. Мәртебесі 401 немесе 403 болатын қате де соны
білдіреді. Басқа қателердің бәрі `onError` функциясына хабарланады, ал клиент егжей-тегжейсіз 500 мәртебесін алады. Жауаптар жақсы сығылады. Мұны проксиге тапсырыңыз.

## WebSocket {#websockets}

`attachWebSocket` қосылымдарды `<basePath>/events` мекенжайында қабылдайды. Фреймворкіңіздің middleware функциялары оларды көрмейді,
сондықтан `authenticate` сұраныс тақырыптарымен жұмыс істеуі керек. Fastify плагиніне мұның бірі де қажет емес: ол қосылымдарды өзі
қабылдайды, хуктар оларды кез келген басқа сұраныс сияқты көреді, ал `allowedOrigins` сияқты параметрлер сол күйінде қалады. Пайдаланушылар аутентификациядан тақырып арқылы өтсе, оның орнына
бірінші хабарламадағы токенді қолданыңыз, өйткені браузерлер WebSocket қосылымына тақырып қоса алмайды:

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

Әдепкі бойынша тек қолданба жұмыс істейтін origin беттері қосыла алады. Прокси бастапқы `Host` мәнін беріп отыруы керек.
[Неліктен](security.md#websocket)

Сол модульдегі `serveWebSocket` бұрын қабылданған сокетті, мысалы өзіңіздің `WebSocketServer` бергенін алады. `ws` жасамаған сокеттер үшін `@synclith/server` ішінде `openSocketSession` бар.

**Серверде басқа WebSocket бұрыннан бар ма?** Онда `attachWebSocket` орнына осы екеуінің бірін қолданыңыз. Node.js әр қосылым туралы
әр кітапханадан сұрайды, ал олардың көбі өздеріне тиесілі емес мекенжайларға да жауап береді. Бір қосылымға берілген екі жауап оны бұзады
немесе процесті аяқтайды.

WebSocket-сіз де бәрі жұмыс істейді. Клиентте `channel: false` орнатыңыз, сонда ол серверді мерзімді түрде сұрап тұрады.

## Өзіңізде бар WebSocket-ті пайдалану {#using-a-websocket-you-already-have}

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

Бірінші хабарлама — `ready`, одан кейін тек өзгерістер келеді. Екінші жартысы
[клиент нұсқаулығында](client.md#using-a-websocket-you-already-have) көрсетілген.

## Python-мен бірге {#together-with-python}

Екі тілдегі серверлер бір дерекқорды пайдаланып, бір клиенттерге қызмет көрсете алады, мысалы қолданба бірінен екіншісіне көшіп жатқанда.
Ол үшін мыналар қажет:

- бірдей `secret`,
- әр анықтамалықтың бірдей атауы, `schema`, `partition` және `scope` мәндері, сондай-ақ бірдей `identify`,
- бірдей деректерді қайтаратын жүктегіштер.

Сонда біреуі бекіткен өзгерісті екіншісі де хабарлайды, ал клиенттер қайсысымен сөйлесіп тұрғанын байқамайды. Тесттер мұны PostgreSQL
және SQLite үшін тексереді.

## Бірнеше сервер процесі {#several-server-processes}

Барлық процесс бір дерекқорды және бірдей `secret` мәнін пайдаланады. Процеске клиенттер қосылып тұрғанда, ол нұсқалар кестесін секундына
бір рет (`pollIntervalMs`) тексереді, сондықтан басқа процесс жасаған өзгерістер шамамен бір секунд ішінде хабарланады.

### PostgreSQL сигналдары {#signals-of-postgresql}

PostgreSQL болса, процестер өзгерісті бір-біріне бірден хабарлай алады:

```ts
const store = new PostgresVersionStore(pool, { notify: true });
```

Сонда нұсқаны өзгертетін транзакция мұны `NOTIFY` арқылы хабарлайды, ал клиенттері бар әр процесс тыңдап тұрады.
[Біздің өлшеуімізде](benchmarks.md#between-processes) бұл жарты секундтың орнына бірнеше миллисекунд алады. Кестені тексеру жалғаса береді және
естілмей қалғанды табады. Оны сиретуге болады, мысалы, `pollIntervalMs: 30_000` арқылы, бірақ барлық процесс пен триггер сигнал жібере бастағаннан кейін ғана. Оған дейін
сигналсыз өзгерістер келесі тексеруді күтеді. Содан кейін өзгеріс сигналы жоғалған жағдайда ғана сонша уақыт күтеді.

- Бұл опция барлық процеске, соның ішінде тек жазатындарға да керек. Оны
  [`postgresTriggers()`](#with-triggers) функциясына да `store: { notify: true }` түрінде беріп, триггерлерді қайта жасаңыз.
- Клиенттер қосылып тұрғанда тыңдау әр қойма үшін пулдың бір қосылымын алады, сондықтан тағы біреуін қарастырыңыз.
  `max: 1` болатын пул қабылданбайды. Бұл қосылым PostgreSQL-ге тікелей немесе сессия режиміндегі пулер арқылы орнатылуы керек. Транзакция режиміндегі PgBouncer сигналдарды
  жоғалтады. Synclith мұны байқап, хабарлайды және `listen_failures` есептегішін арттырады.
- `pool.end()` осы қосылымның босауын күтеді. Процесті тоқтатқанда алдымен WebSocket қосылымдарын жабыңыз.
- Екі фазалы бекітуі бар транзакцияларда PostgreSQL `NOTIFY` командасына рұқсат бермейді. Бұл опция қосулы болса, нұсқаны өзгертетін
  мұндай транзакция (триггер арқылы өзгертсе де) `PREPARE TRANSACTION` кезінде қатемен аяқталады.
- `NOTIFY` бар транзакцияларды PostgreSQL бүкіл дерекқорда кезекпен бекітеді. Анықтамалық деректер сирек өзгеретіндіктен, бұл
  байқалмайды. Үнемі жазылып тұратын кестелердегі [триггерлер](#with-triggers) үшін бұл маңызды.
- Дерекқор пайдаланушысына қосымша құқықтар керек емес.
- Сигнал ненің өзгергенін айтпайды. Оны дерекқорға қосыла алатын кез келген адам жібере алады, бірақ ол тек нұсқалар кестесін бір рет
  тексертеді.

Басқа дерекқор немесе өз хабар алмасу жүйеңіз болса, ол өзгеріс туралы хабарлағанда `sync.nudge()` шақырыңыз.

## Мониторинг {#monitoring}

`sync.metrics.snapshot()` осы процестің есептегіштерін қайтарады, ал `onEvent` оларды бір-бірлеп хабарлайды. Атаулары
[Python-дағымен бірдей](server.md#monitoring).

```ts
const sync = createSynclithServer({
  identify: (user: User) => user.id,
  onEvent: (name, { amount }) => events.labels(name).inc(amount),
  onError: (error, message) => logger.error({ error }, message),
});
```

`onError` нәтижесін ешкім күтпейтін қателерді, мысалы жүктегіштің сәтсіздігін алады. Әдепкі бойынша олар `console.error` ішіне түседі.
`sync.connections.length` дәл қазір қанша клиент қосылып тұрғанын көрсетеді.

## Опциялар {#options}

| Опция                      | Әдепкі мәні     | Мағынасы                                                                                                          |
| -------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `store`                    | жад             | Ревизиялар қайда сақталады                                                                                        |
| `identify`                 | міндетті        | Пайдаланушының тұрақты идентификаторы, тенантты қоса алғанда                                                      |
| `secret`                   |                 | Браузерлер көретін дайджесттердің кілті. Оны міндетті түрде орнатыңыз.                                            |
| `payloadCacheSize`         | 256             | Жадта сақталатын серияланған анықтамалықтар саны. Кілті — нұсқа, сондықтан жаңа нұсқа әрқашан қайта жүктеледі.    |
| `maxConcurrentLoads`       | 8               | Бір мезгілде жұмыс істейтін жүктегіштер саны. Қосылымдар пулының көлемінен аз болсын.                             |
| `pollIntervalMs`           | 1000            | Нұсқалар кестесі қаншалықты жиі қаралады                                                                          |
| `heartbeatIntervalMs`      | 20 000          | Бос тұрған қосылымдарға хабарлама қаншалықты жиі жіберіледі                                                       |
| `reauthenticateIntervalMs` | 60 000          | Қосылымның тіркелгі деректері қанша уақыттан кейін қайта тексеріледі                                              |
| `auditIntervalMs`          | 0               | Клиенттер қосылып тұрғандағы [аудиттер](#finding-changes-nobody-has-reported) арасындағы уақыт. 0 оларды өшіреді. |
| `auditRepair`              | `false`         | Мұндай аудит тапқан өзгерістері үшін жаңа нұсқа жасайды. Өзіңіз шақырсаңыз: `audit({ repair: true })`             |
| `onEvent`                  |                 | Әр метриканы алады                                                                                                |
| `onError`                  | `console.error` | Ешкім күтпейтін қателерді алады                                                                                   |

**Дерекқорды сақтық көшірмеден қалпына келтіргеннен кейін** `await sync.rotateEpoch()` шақырыңыз. Әйтпесе ревизиялар басқа мазмұнмен
қайталанып, клиенттер оны байқамас еді.
