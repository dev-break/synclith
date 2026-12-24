# Сервер нұсқаулығы {#server-guide}

Бұл бет Python кітапханасы туралы. Node.js үшін [бөлек нұсқаулық](server-node.md) бар.

- [Анықтамалықтар](#datasets)
- [Нұсқалар қоймасы](#version-stores)
- [Өзгерістерді анықтау](#detecting-changes)
- [Рұқсаттар](#permissions)
- [Маңызды операциялар](#critical-operations)
- [Эндпоинттер](#endpoints)
- [Өзіңізде бар WebSocket-ті пайдалану](#using-a-websocket-you-already-have)
- [Бірнеше сервер процесі](#several-server-processes)
- [Мониторинг](#monitoring)
- [Опциялар](#options)

## Анықтамалықтар {#datasets}

```python
@sync.dataset(
    "price-lists",
    schema=2,  # structure of the data
    partition=lambda user: str(user.org_id),  # versioned separately per organization
    scope=lambda user: user.role,  # content depends on the role
    access=lambda user: user.can_see_prices,  # otherwise the dataset does not exist
)
def price_lists(view):
    with SessionLocal() as session:
        return load_price_lists(session, org_id=int(view.partition), role=view.scope)
```

Жүктегіш `json.dumps` қабылдайтын кез келген мәнді қайтарады. Ол `async` бола алады; басқа функциялар жұмысшы ағында
(worker thread) орындалады. Барлығына бірдей деректердің жүктегіші аргумент алмайды.

**Нені қайда көрсету керек?**

| Деректер                                       | Не қолдану керек                                             |
| ---------------------------------------------- | ------------------------------------------------------------ |
| барлығына бірдей                               | ештеңе                                                       |
| тенантқа тиесілі                               | `partition`. Өзгеріс тек сол тенантқа әсер етеді.            |
| рөлге, тілге, рұқсаттар жиынына қарай өзгереді | `scope`. Кез келген JSON мәні, жиындарды (set) қоса алғанда. |
| әр пайдаланушыда әртүрлі                       | `scope=lambda user: user.id` немесе оларды мүлде кэштемеңіз  |
| кейбір пайдаланушыларға көрінбеуі керек        | `access`                                                     |

Жүктегіштер бөлім мен қолжетімділік аясын `View` объектісінде алады, ал пайдаланушыны ешқашан алмайды. [Неліктен](security.md#loaders-cannot-leak-between-users)

Құрылым ескі фронтендтер өңдей алмайтындай өзгерсе, `schema` мәнін арттырыңыз.

## Нұсқалар қоймасы {#version-stores}

**`SQLAlchemyVersionStore`** ревизияларды деректеріңіздің жанында, PostgreSQL немесе SQLite дерекқорында сақтайды. Басқа
дерекқорлар қабылданбайды, өйткені оларда upsert пен бұғаттау басқаша жұмыс істейді және біз оларды тексерген жоқпыз.

Оған екі шағын кесте қажет. Оларды `store.create_tables()` арқылы, async engine үшін `await store.create_tables_async()`
арқылы немесе Alembic көмегімен жасаңыз:

```python
store = SQLAlchemyVersionStore(engine, metadata=Base.metadata)  # autogenerate finds the tables
```

**`MemoryVersionStore`** әдепкі бойынша қолданылады. Ол жалғыз процестің кодында немесе конфигурациясында тұратын
деректерге жарайды. Әр қайта іске қосу жаңа эпоханы бастайды, сондықтан клиенттер бәрін бір рет жүктеп алады. Ол дерекқор
транзакциясына қосылудан бас тартады, өйткені нұсқа мен деректердің келісімділігін қамтамасыз ете алмас еді.

## Өзгерістерді анықтау {#detecting-changes}

### Автоматты түрде, SQLAlchemy арқылы {#automatically-with-sqlalchemy}

```python
from synclith.sqlalchemy import track

track(
    sync,
    SessionLocal,
    {
        Country: "countries",
        Department: ("departments", "org_id"),  # partitioned by this column
    },
)
```

Бұл `session.add()`, өзгертілген атрибуттар, `session.delete()`, сондай-ақ ORM қолдайтын `insert()`, `update()` және
`delete()` командаларын қамтиды. Бизнес-логикаңыз өзгермейді. Бір транзакция бір жаңа нұсқа жасайды, ал кері қайтарылған
транзакция ешқандай нұсқа жасамайды.

Async сессияларды қолдансаңыз, олардың негізінде жатқан синхронды сессиялардың класын беріңіз:

```python
class SyncSession(Session):
    pass


SessionLocal = async_sessionmaker(engine, sync_session_class=SyncSession)
track(sync, SyncSession, {Country: "countries"})
```

### Айқын түрде {#explicitly}

`track()` мәтін түріндегі SQL-ді, кестелерге тікелей қолданылатын Core командаларын және ескі `Session.bulk_*` әдістерін
көрмейді. Мұндай өзгерісті сол транзакцияның ішінде өзіңіз хабарлаңыз:

```python
with SessionLocal.begin() as session:
    session.execute(text("UPDATE countries SET name = upper(name)"))
    sync.bump("countries", tx=session)
```

`sync.bump("departments", partition="42", tx=session)` бір бөлімді өзгертеді, ал `partition` берілмесе — барлық бөлімді.
Async сессияда: `await session.run_sync(lambda s: sync.bump("countries", tx=s))`.

### Триггерлер арқылы {#with-triggers}

Кестеге басқа сервистер, скрипттер немесе адамдар да жазатын болса, мұны PostgreSQL-ге тапсырыңыз:

```python
from synclith.sqlalchemy import postgres_triggers

for statement in postgres_triggers(store, "departments", "departments", partition_column="org_id"):
    connection.exec_driver_sql(statement)
```

Бұл командаларды миграцияға қосыңыз. Триггерлер әр жол үшін емес, әр SQL командасы үшін бір рет орындалады. Бір кестеге не
триггерлерді, не `track()` функциясын қолданыңыз.

### Ешкім хабарламаған өзгерістерді табу {#finding-changes-nobody-has-reported}

Деректер осының бәрін айналып өтіп өзгертілсе, нұсқа бұрынғы күйінде қалады. Ескі деректер клиенттерде де, сервердің жадында да сақталады,
ал `require_current()` оларды қабылдайды. Мұндай өзгерістерді аудит табады. Ол жүктегіштерді қайта шақырып, нәтижені осы процесс дәл сол
нұсқамен бұрын берген деректермен салыстырады:

```python
sync = Synclith(store, identify=identify, audit_interval=600)
```

Клиенттер WebSocket арқылы қосылып тұрғанда жадтағының бәрі әр он минут сайын тексеріледі. Жаңа нұсқасыз өзгергеннің бәрі үшін аудит
`unreported_changes` есептегішін арттырып, логқа ескерту жазады, жаңа нұсқа пайда болғанша мұны әр жолы қайталайды. Кестеге кім жазатынын анықтап,
сол жерге `track()`, `bump()` немесе триггер қосыңыз.

`audit_repair=True` болса, аудит жетіспейтін нұсқаны өзі жасайды, клиенттер көшірмелерін ауыстырады. Бұл — өзгерістерді анықтау тәсілі
емес, сақтандыру: келесі аудитке дейін бәрі ескірген деректермен жұмыс істейді.

Тестте аудитті өзіңіз шақырыңыз. Импорт, скрипт немесе әкімші құралы өз өзгерістерін хабарлай ма, осыдан көрінеді:

```python
async def test_nightly_import_reports_its_changes():
    await sync.fetch(user, "countries")  # now there is something to compare with
    run_nightly_import()
    assert await sync.audit() == []
```

Аудит туралы білу керек жайттар:

- Ол осы процестің жадында тұрғанды ғана қамтиды. Процесс анықтамалықты әлі бермей тұрғанда немесе қайта іске қосылар алдында жасалған
  өзгеріс байқалмай қалады. `payload_cache_size` 0 болмауы тиіс.
- Деректер бірдей болса, жүктегіш те бірдей нәтиже қайтаруы керек, сондықтан жолдарды SQL сұрауында сұрыптаңыз. Тек реті өзгеше болса немесе бір
  секундтан кейін нәтиже басқаша болса, аудит қорытынды жасай алмай, `audits_inconclusive` есептегішін арттырады.
- Уақытқа қарай, бірақ баяуырақ өзгеретін мән, мысалы, ағымдағы күн, ешкім хабарламаған өзгеріс болып көрінеді. Оны деректерге қоспаңыз.
- Тұрақты аудит жүктегіштерді сұраныстардан тыс, жадтағы әр анықтамалық, бөлім және қолжетімділік аясы үшін бірінен соң бірін шақырады.
  Жүктегішке `view` ішінде келетін мән жеткілікті болуы керек. Middleware басқа жерде сақтайтын нәрсе, мысалы, ағымдағы тенант, ол жерде
  болмайды.
- Бір минуттан ұзақ жұмыс істейтін жүктегіш сәтсіз деп саналады, ал аудит оны нәтиже қайтарғанша өткізіп жібереді. Осындай екі жүктегіш
  қайтпай тұрғанда аудит қалғандарын да шақырмай, қатемен аяқталады, `audit()` те солай. Сондықтан жауап бермей қалған дереккөз ең көбі бірнеше қосылымды ғана алады.
- `audit()` анық өзгергенді қайтарады. Жүктегіштердің сәтсіздіктері мен нәтижесіз тексерулер тізімге кірмейді, олар логқа және
  есептегіштерге түседі.
- Табылғанды түзету үшін өзіңіз жазған нұсқалар қоймасына `bump_alone()` әдісі керек.

## Рұқсаттар {#permissions}

Рұқсаттар әр сұраныс сайын тексеріледі, сондықтан ешкім көруге құқығы жоқ деректерді алмайды. Өзгеріс ашық беттерде бірден
күшіне енуі үшін оны сол өзгерістің транзакциясында хабарлаңыз:

```python
with SessionLocal.begin() as session:
    user.role = "auditor"
    sync.access_changed(sync.identity(user), tx=session)
```

## Маңызды операциялар {#critical-operations}

```python
with SessionLocal.begin() as session:
    sync.require_current(user, body.versions, datasets=["tax-rates", "categories"], tx=session)
    ...
```

Оны транзакцияда бірінші болып шақырыңыз және операция тәуелді анықтамалықтардың бәрін тізіп көрсетіңіз. Нұсқа берілмесе
немесе ескірген болса, не пайдаланушы қолжетімділігінен айырылса, ол `StaleReferenceError` қатесін шығарады. Транзакция
аяқталғанша нұсқалар өзгере алмайды.

Ол клиенттегі деректердің өзекті болғанын тексереді. Операцияға рұқсат бар-жоғын немесе оның мәндері мағыналы екенін
тексермейді. Мұны бұрынғыша өзіңіз тексеріңіз.

Анықтамалықты оны тексерген транзакцияның ішінде өзгертпеуге тырысыңыз. Мұндай екі транзакция бір мезгілде орындалса,
бірін-бірі күтіп қалады да, PostgreSQL олардың біреуін тоқтатады.

## Эндпоинттер {#endpoints}

```python
app.mount("/api/synclith", create_app(sync, authenticate=current_user))
```

`authenticate` Starlette кітапханасының `HTTPConnection` объектісін, яғни сұранысты немесе WebSocket қосылымын қабылдап, сіздің
пайдаланушыңызды қайтарады. `None` немесе статусы 401 не 403 болатын `HTTPException` «жүйеге кірмеген» дегенді білдіреді.
Функция синхронды да, асинхронды да бола алады.

Пайдаланушылар аутентификациядан HTTP тақырыбы арқылы өтсе, WebSocket-ке арналған функцияны да беріңіз:

```python
create_app(
    sync,
    authenticate=lambda connection: user_from_header(connection.headers.get("authorization")),
    authenticate_socket=lambda socket, token: user_from_token(token),
    allowed_origins={"https://app.example.com"},
)
```

Жауаптар жақсы сығылады. Мұны проксиге тапсырыңыз немесе Starlette кітапханасының `GZipMiddleware` компонентін қосыңыз.

**Басқа фреймворктар.** `create_app()` ASGI қолданбасын қайтарады. Ол Django немесе басқа фреймворкпен қатар, бір проксидің
артында жұмыс істей алады. Өз эндпоинттеріңізді жазу үшін сериалданған жауапты қайтаратын және `ProtocolError` қатесін
шығаратын `await sync.handle_sync(user, json_body)` функциясын және төмендегі қосылымды пайдаланыңыз.

## Өзіңізде бар WebSocket-ті пайдалану {#using-a-websocket-you-already-have}

```python
@app.websocket("/ws")
async def websocket(socket: WebSocket):
    await socket.accept()
    user = await authenticate(socket)

    async def send(message: dict) -> None:
        await socket.send_json({"synclith": message})

    async def user_again() -> User | None:
        return await authenticate(socket)

    async with sync.connect(user, send, reauthenticate=user_again) as connection:

        async def close_socket() -> None:
            # Without notifications, the client must not believe that it is connected.
            await connection.closed.wait()
            await socket.close(4401 if connection.revoked else 1011)

        closing = asyncio.create_task(close_socket())
        try:
            async for message in socket.iter_json():
                ...  # your messages, as before
        finally:
            closing.cancel()
```

`sync.connect()` бірден `ready` хабарламасын, одан кейін тек өзгерістерді жібереді. Екінші жартысы
[клиент нұсқаулығында](client.md#using-a-websocket-you-already-have) көрсетілген.

## Бірнеше сервер процесі {#several-server-processes}

Барлық процесс `SQLAlchemyVersionStore` үшін бір дерекқорды және бірдей `secret` мәнін пайдалануы керек. Басқа ештеңе қажет
емес. Процеске клиенттер қосылып тұрғанда, ол нұсқалар кестесін секундына бір рет (`poll_interval`) тексереді, сондықтан басқа
процесс жасаған өзгерістер шамамен бір секунд ішінде хабарланады.

Бұл ортақ PostgreSQL-ді, сондай-ақ ортақ SQLite-ты пайдаланатын екі процеспен тексерілген. Үлкен кластерлерде тексерілген жоқ.

### PostgreSQL сигналдары {#signals-of-postgresql}

PostgreSQL болса, процестер өзгерісті бір-біріне бірден хабарлай алады:

```python
store = SQLAlchemyVersionStore(engine, notify=True)
```

Сонда нұсқаны өзгертетін транзакция мұны `NOTIFY` арқылы хабарлайды, ал клиенттері бар әр процесс тыңдап тұрады.
[Біздің өлшеуімізде](benchmarks.md#between-processes) бұл жарты секундтың орнына бірнеше миллисекунд алады. Кестені тексеру жалғаса береді және
естілмей қалғанды табады. Оны сиретуге болады, мысалы, `poll_interval=30` арқылы, бірақ барлық процесс пен триггер сигнал жібере бастағаннан кейін ғана. Оған дейін
сигналсыз өзгерістер келесі тексеруді күтеді. Содан кейін өзгеріс сигналы жоғалған жағдайда ғана сонша уақыт күтеді.

- Бұл опция барлық процеске, соның ішінде тек жазатындарға да керек. Оны өзгерткеннен кейін
  [триггерлерді](#with-triggers) қайта жасаңыз.
- Клиенттер қосылып тұрғанда әр процесс пулдан бөлек тағы бір қосылым алады. Тыңдау psycopg, psycopg2 және asyncpg драйверлерімен жұмыс істейді. Бұл қосылым PostgreSQL-ге тікелей немесе сессия режиміндегі пулер арқылы орнатылуы керек. Транзакция режиміндегі PgBouncer сигналдарды
  жоғалтады. Synclith мұны байқап, хабарлайды және `listen_failures` есептегішін арттырады.
- Екі фазалы бекітуі бар транзакцияларда PostgreSQL `NOTIFY` командасына рұқсат бермейді. Бұл опция қосулы болса, нұсқаны өзгертетін
  мұндай транзакция (триггер арқылы өзгертсе де) `PREPARE TRANSACTION` кезінде қатемен аяқталады.
- `NOTIFY` бар транзакцияларды PostgreSQL бүкіл дерекқорда кезекпен бекітеді. Анықтамалық деректер сирек өзгеретіндіктен, бұл
  байқалмайды. Үнемі жазылып тұратын кестелердегі [триггерлер](#with-triggers) үшін бұл маңызды.
- Дерекқор пайдаланушысына қосымша құқықтар керек емес.
- Сигнал ненің өзгергенін айтпайды. Оны дерекқорға қосыла алатын кез келген адам жібере алады, бірақ ол тек нұсқалар кестесін бір рет
  тексертеді.

Басқа дерекқор немесе өз хабар алмасу жүйеңіз болса, ол өзгеріс туралы хабарлағанда `sync.nudge()` шақырыңыз.

## Мониторинг {#monitoring}

`sync.metrics.snapshot()` осы процестің есептегіштерін қайтарады. `on_event` оларды бір-бірлеп хабарлайды:

```python
from prometheus_client import Counter

EVENTS = Counter("synclith_events_total", "What Synclith does", ["event"])

sync = Synclith(
    store,
    identify=identify,
    on_event=lambda name, details: EVENTS.labels(name).inc(details["amount"]),
)
```

| Есептегіш                                                                                           | Мағынасы                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync_requests`                                                                                     | `/sync` эндпоинтіне келген сұраныстар                                                                                                                            |
| `datasets_current`, `datasets_changed`, `datasets_ahead`, `datasets_unavailable`                    | Әр анықтамалық бойынша нәтижелер                                                                                                                                 |
| `loads`, `load_seconds`, `load_failures`                                                            | Жүктегіш шақырулары                                                                                                                                              |
| `payload_cache_hits`                                                                                | Жүктегішті шақырмай берілген жауаптар                                                                                                                            |
| `connections_opened`, `connections_closed`, `connections_revoked`                                   | WebSocket қосылымдары                                                                                                                                            |
| `notifications_sent`, `notifications_failed`                                                        | Жеткізу                                                                                                                                                          |
| `polls`, `poll_failures`                                                                            | Нұсқалар кестесін тексеру                                                                                                                                        |
| `signals`, `listen_failures`                                                                        | Естілген [сигналдар](#signals-of-postgresql), соның ішінде осы процестің өз сигналдары және тыңдау басталғандағы біреуі, сондай-ақ оларды ести алмаған жағдайлар |
| `context_mismatches`, `unauthenticated_requests`, `unauthenticated_connections`, `rejected_origins` | Қабылданбағандар                                                                                                                                                 |
| `stale_operations_rejected`                                                                         | `require_current()` тоқтатқан операциялар                                                                                                                        |
| `audits`, `audit_failures`                                                                          | [Аудит](#finding-changes-nobody-has-reported) кезіндегі тексерулер және қатемен аяқталған аудиттер                                                               |
| `unreported_changes`, `audits_inconclusive`                                                         | Оның тапқандары                                                                                                                                                  |

`len(sync.connections)` — дәл қазір қосылып тұрған клиенттер саны. Мына есептегіштерге ескерту (alert) орнатқан жөн:
`load_failures`, `poll_failures`, `listen_failures`, `audit_failures`, `unreported_changes` және әдетте қате бапталған проксиді білдіретін `rejected_origins`.

## Опциялар {#options}

| Опция                     | Әдепкі мән | Мағынасы                                                                                                                  |
| ------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------- |
| `store`                   | жад        | Ревизиялар сақталатын орын                                                                                                |
| `identify`                | міндетті   | Пайдаланушының тенантты қоса алғандағы тұрақты идентификаторы                                                             |
| `secret`                  |            | Браузерлер көре алатын дайджестердің кілті. Оны міндетті түрде орнатыңыз.                                                 |
| `payload_cache_size`      | 256        | Жадта сақталатын сериалданған анықтамалықтар саны. Олардың кілті — нұсқа, сондықтан жаңа нұсқа әрқашан қайта жүктеледі.   |
| `max_concurrent_loads`    | 8          | Бір уақытта орындалатын жүктегіштер саны. Ол қосылымдар пулының өлшемінен аз болуы керек.                                 |
| `poll_interval`           | 1.0        | Нұсқалар кестесін тексерулер арасындағы уақыт, секунд                                                                     |
| `heartbeat_interval`      | 20.0       | Бос тұрған қосылымдардағы хабарламалар арасындағы уақыт, секунд                                                           |
| `reauthenticate_interval` | 60.0       | Қосылымның тіркелгі деректері қайта тексерілгенге дейінгі уақыт, секунд                                                   |
| `audit_interval`          | 0          | Клиенттер қосылып тұрғандағы [аудиттер](#finding-changes-nobody-has-reported) арасындағы уақыт, секунд. 0 оларды өшіреді. |
| `audit_repair`            | `False`    | Мұндай аудит тапқан өзгерістері үшін жаңа нұсқа жасайды. Өзіңіз шақырсаңыз: `audit(repair=True)`                          |
| `on_event`                |            | Әр метриканы қабылдайды                                                                                                   |

**Дерекқорды сақтық көшірмеден қалпына келтіргеннен кейін** `await sync.rotate_epoch()` шақырыңыз. Әйтпесе ревизиялар басқа
мазмұнмен қайталанып, клиенттер мұны ажырата алмас еді.
