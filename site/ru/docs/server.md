# Руководство по серверу {#server-guide}

Здесь описана библиотека для Python. Для Node.js есть [отдельное руководство](server-node.md).

- [Справочники](#datasets)
- [Хранилища версий](#version-stores)
- [Как обнаруживаются изменения](#detecting-changes)
- [Права доступа](#permissions)
- [Критичные операции](#critical-operations)
- [Эндпоинты](#endpoints)
- [Если WebSocket у вас уже есть](#using-a-websocket-you-already-have)
- [Несколько серверных процессов](#several-server-processes)
- [Мониторинг](#monitoring)
- [Параметры](#options)

## Справочники {#datasets}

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

Загрузчик возвращает всё, что принимает `json.dumps`. Он может быть `async`, остальные функции выполняются в рабочем
потоке. Если данные одинаковы для всех, загрузчик не принимает аргументов.

**Что куда относится?**

| Данные                                       | Используйте                                              |
| -------------------------------------------- | -------------------------------------------------------- |
| одинаковы для всех                           | ничего                                                   |
| принадлежат тенанту                          | `partition`. Изменение затрагивает только этого тенанта. |
| зависят от роли, языка, набора прав          | `scope`. Любое значение JSON, а также множества.         |
| свои у каждого пользователя                  | `scope=lambda user: user.id` или не кешируйте их вовсе   |
| не должны быть видны некоторым пользователям | `access`                                                 |

Загрузчики получают раздел и область доступа в объекте `View` и никогда не получают пользователя. [Почему](security.md#loaders-cannot-leak-between-users)

Увеличивайте `schema`, когда структура меняется так, что старые версии фронтенда с ней не справятся.

## Хранилища версий {#version-stores}

**`SQLAlchemyVersionStore`** хранит ревизии рядом с вашими данными, в PostgreSQL или SQLite. С другими базами данных
он работать отказывается: upsert и блокировки ведут себя там иначе, и мы их не тестировали.

Ему нужны две небольшие таблицы. Создайте их с помощью `store.create_tables()`, для асинхронных движков с помощью
`await store.create_tables_async()` или через Alembic:

```python
store = SQLAlchemyVersionStore(engine, metadata=Base.metadata)  # autogenerate finds the tables
```

**`MemoryVersionStore`** используется по умолчанию. Он подходит для данных, которые живут в коде или конфигурации
одного процесса. Каждый перезапуск начинает новую эпоху, поэтому клиенты один раз загружают всё заново. Участвовать в
транзакции базы данных он отказывается, потому что не смог бы сохранить согласованность версии и данных.

## Как обнаруживаются изменения {#detecting-changes}

### Автоматически, с SQLAlchemy {#automatically-with-sqlalchemy}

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

Так учитываются `session.add()`, изменённые атрибуты, `session.delete()`, а также ORM-запросы `insert()`, `update()` и
`delete()`. Бизнес-логика не меняется. Одна транзакция создаёт одну новую версию, а при откате новая версия не
появляется.

Для асинхронных сессий передайте класс синхронных сессий, на которых они основаны:

```python
class SyncSession(Session):
    pass


SessionLocal = async_sessionmaker(engine, sync_session_class=SyncSession)
track(sync, SyncSession, {Country: "countries"})
```

### Явно {#explicitly}

`track()` не видит текстовый SQL, запросы Core к таблицам и старые методы `Session.bulk_*`. Сообщите об изменении сами, в
той же транзакции:

```python
with SessionLocal.begin() as session:
    session.execute(text("UPDATE countries SET name = upper(name)"))
    sync.bump("countries", tx=session)
```

`sync.bump("departments", partition="42", tx=session)` отмечает изменение в одном разделе, без `partition` во всех. С
асинхронной сессией: `await session.run_sync(lambda s: sync.bump("countries", tx=s))`.

### С помощью триггеров {#with-triggers}

Если в таблицу пишут и другие сервисы, скрипты или люди, поручите это PostgreSQL:

```python
from synclith.sqlalchemy import postgres_triggers

for statement in postgres_triggers(store, "departments", "departments", partition_column="org_id"):
    connection.exec_driver_sql(statement)
```

Поместите эти команды в миграцию. Триггеры срабатывают один раз на SQL-запрос, а не на каждую строку. Для одной таблицы
используйте либо триггеры, либо `track()`.

### Как найти изменения, о которых никто не сообщил {#finding-changes-nobody-has-reported}

Если изменить данные в обход всего этого, версия останется прежней. Старые данные остаются у клиентов и в памяти сервера, и
`require_current()` их принимает. Такие изменения находит аудит. Он снова вызывает загрузчики и сравнивает результат с тем, что этот
процесс отдавал под той же версией:

```python
sync = Synclith(store, identify=identify, audit_interval=600)
```

Пока клиенты подключены по WebSocket, всё, что лежит в памяти, проверяется каждые десять минут. Для всего, что изменилось без новой
версии, аудит увеличивает `unreported_changes` и пишет предупреждение в лог, и так каждый раз, пока новая версия не появится. Выясните, кто пишет
в таблицу, и добавьте туда `track()`, `bump()` или триггер.

С `audit_repair=True` аудит сам создаёт недостающую версию, и клиенты заменяют свои копии. Это страховка, а не способ обнаруживать
изменения: до следующего аудита все работают с устаревшими данными.

В тесте вызовите аудит сами. Так видно, сообщает ли о своих изменениях импорт, скрипт или инструмент администратора:

```python
async def test_nightly_import_reports_its_changes():
    await sync.fetch(user, "countries")  # now there is something to compare with
    run_nightly_import()
    assert await sync.audit() == []
```

Что нужно знать об аудите:

- Он охватывает то, что этот процесс держит в памяти. Изменение, сделанное до того, как процесс отдал справочник, или прямо перед
  перезапуском, останется незамеченным. `payload_cache_size` не может быть 0.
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
  лог и в счётчики.
- Чтобы исправлять найденное, вашему собственному хранилищу версий нужен метод `bump_alone()`.

## Права доступа {#permissions}

Права вычисляются при каждом запросе, поэтому никто не получает того, что ему нельзя видеть. Чтобы изменение прав сразу
подействовало на открытых страницах, сообщите о нём в той же транзакции:

```python
with SessionLocal.begin() as session:
    user.role = "auditor"
    sync.access_changed(sync.identity(user), tx=session)
```

## Критичные операции {#critical-operations}

```python
with SessionLocal.begin() as session:
    sync.require_current(user, body.versions, datasets=["tax-rates", "categories"], tx=session)
    ...
```

Вызывайте эту проверку в транзакции первой и перечисляйте всё, от чего зависит операция. Если версия отсутствует или
устарела либо пользователь потерял доступ, возникает исключение `StaleReferenceError`. До конца транзакции версии
измениться не могут.

Проверяется, что у клиента были актуальные данные. Не проверяется, разрешена ли операция и имеют ли смысл её значения.
Это делайте так же, как раньше.

Старайтесь не менять справочник в той же транзакции, которая его проверила. Две такие транзакции, запущенные
одновременно, будут ждать друг друга, и PostgreSQL отменит одну из них.

## Эндпоинты {#endpoints}

```python
app.mount("/api/synclith", create_app(sync, authenticate=current_user))
```

`authenticate` получает `HTTPConnection` из Starlette, то есть запрос или WebSocket, и возвращает вашего пользователя. `None`
или `HTTPException` со статусом 401 или 403 означает «вход не выполнен». Функция может быть синхронной или асинхронной.

Если пользователи аутентифицируются через заголовок, задайте и вариант для WebSocket:

```python
create_app(
    sync,
    authenticate=lambda connection: user_from_header(connection.headers.get("authorization")),
    authenticate_socket=lambda socket, token: user_from_token(token),
    allowed_origins={"https://app.example.com"},
)
```

Ответы хорошо сжимаются. Поручите это прокси или добавьте `GZipMiddleware` из Starlette.

**Другие фреймворки.** `create_app()` возвращает ASGI-приложение, которое может работать рядом с Django или другим
фреймворком за тем же прокси. Чтобы написать собственные эндпоинты, используйте `await sync.handle_sync(user, json_body)`,
который возвращает сериализованный ответ и выбрасывает `ProtocolError`, и соединение, описанное ниже.

## Если WebSocket у вас уже есть {#using-a-websocket-you-already-have}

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

`sync.connect()` сразу отправляет `ready`, а затем только изменения. Вторая половина описана в
[руководстве по клиенту](client.md#using-a-websocket-you-already-have).

## Несколько серверных процессов {#several-server-processes}

Все процессы должны использовать одну и ту же базу данных для `SQLAlchemyVersionStore` и одинаковый `secret`. Больше ничего
не нужно. Пока к процессу подключены клиенты, он раз в секунду (`poll_interval`) заглядывает в таблицу версий. Поэтому об
изменениях, сделанных другим процессом, клиенты узнают примерно в пределах секунды.

Это проверено с двумя процессами на общей PostgreSQL и на общей SQLite. На больших кластерах это не проверялось.

### Сигналы PostgreSQL {#signals-of-postgresql}

С PostgreSQL процессы могут сообщать друг другу об изменении сразу:

```python
store = SQLAlchemyVersionStore(engine, notify=True)
```

Тогда транзакция, которая меняет версию, сообщает об этом через `NOTIFY`, а каждый процесс, к которому подключены клиенты, слушает. В
[нашем замере](benchmarks.md#between-processes) это занимает несколько миллисекунд вместо половины секунды. Опрос таблицы продолжается и
находит то, что не удалось услышать. Его можно сделать реже, например с `poll_interval=30`, но только когда сигналы посылают уже все процессы и триггеры. До этого изменения без
сигнала ждут следующего опроса. Потом столько ждать придётся, только если сигнал потерялся.

- Параметр нужен всем процессам, в том числе тем, которые только пишут. После его изменения создайте
  [триггеры](#with-triggers) заново.
- Пока подключены клиенты, каждый процесс занимает ещё одно соединение, сверх пула. Прослушивание работает с psycopg, psycopg2 и asyncpg. Соединение должно идти к PostgreSQL напрямую или через пулер в режиме сессий. PgBouncer в режиме транзакций теряет
  сигналы. Synclith это замечает, сообщает и увеличивает `listen_failures`.
- В транзакциях с двухфазной фиксацией PostgreSQL не разрешает `NOTIFY`. С этим параметром такая транзакция завершится ошибкой на
  `PREPARE TRANSACTION`, если она меняет версию, в том числе через триггер.
- Транзакции с `NOTIFY` PostgreSQL фиксирует по очереди во всей базе данных. Справочные данные меняются слишком редко, чтобы это было
  заметно. Для [триггеров](#with-triggers) на таблицах, в которые пишут постоянно, это уже важно.
- Дополнительные права пользователю базы данных не нужны.
- Сигнал не говорит, что именно изменилось. Послать его может любой, кто имеет доступ к базе данных, но вызовет он только обращение к
  таблице версий.

С другой базой данных или собственной системой обмена сообщениями вызывайте `sync.nudge()`, когда она сообщает об изменении.

## Мониторинг {#monitoring}

`sync.metrics.snapshot()` возвращает счётчики этого процесса. `on_event` сообщает о них по одному:

```python
from prometheus_client import Counter

EVENTS = Counter("synclith_events_total", "What Synclith does", ["event"])

sync = Synclith(
    store,
    identify=identify,
    on_event=lambda name, details: EVENTS.labels(name).inc(details["amount"]),
)
```

| Счётчик                                                                                             | Описание                                                                                                                                             |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync_requests`                                                                                     | Запросы к `/sync`                                                                                                                                    |
| `datasets_current`, `datasets_changed`, `datasets_ahead`, `datasets_unavailable`                    | Результаты по справочникам                                                                                                                           |
| `loads`, `load_seconds`, `load_failures`                                                            | Вызовы загрузчиков                                                                                                                                   |
| `payload_cache_hits`                                                                                | Ответы без вызова загрузчика                                                                                                                         |
| `connections_opened`, `connections_closed`, `connections_revoked`                                   | Соединения WebSocket                                                                                                                                 |
| `notifications_sent`, `notifications_failed`                                                        | Доставка                                                                                                                                             |
| `polls`, `poll_failures`                                                                            | Обращения к таблице версий                                                                                                                           |
| `signals`, `listen_failures`                                                                        | Услышанные [сигналы](#signals-of-postgresql), в том числе от этого же процесса и один в начале прослушивания, и случаи, когда их не удаётся услышать |
| `context_mismatches`, `unauthenticated_requests`, `unauthenticated_connections`, `rejected_origins` | Отказы                                                                                                                                               |
| `stale_operations_rejected`                                                                         | Операции, остановленные `require_current()`                                                                                                          |
| `audits`, `audit_failures`                                                                          | Проверки в ходе [аудита](#finding-changes-nobody-has-reported) и аудиты, которые завершились ошибкой                                                 |
| `unreported_changes`, `audits_inconclusive`                                                         | Что он нашёл                                                                                                                                         |

`len(sync.connections)` показывает, сколько клиентов подключено прямо сейчас. Оповещения стоит настроить на
`load_failures`, `poll_failures`, `listen_failures`, `audit_failures`, `unreported_changes` и `rejected_origins`. Последний обычно указывает на неверно настроенный прокси.

## Параметры {#options}

| Параметр                  | По умолчанию | Описание                                                                                                                      |
| ------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `store`                   | в памяти     | Где хранятся ревизии                                                                                                          |
| `identify`                | обязателен   | Постоянный идентификатор пользователя, включая тенанта                                                                        |
| `secret`                  |              | Ключ для дайджестов, которые видны браузерам. Задайте его.                                                                    |
| `payload_cache_size`      | 256          | Сколько сериализованных справочников хранится в памяти. В ключ входит версия, поэтому новая версия всегда загружается заново. |
| `max_concurrent_loads`    | 8            | Сколько загрузчиков работает одновременно. Значение должно быть меньше размера вашего пула соединений.                        |
| `poll_interval`           | 1.0          | Секунды между обращениями к таблице версий                                                                                    |
| `heartbeat_interval`      | 20.0         | Секунды между сообщениями в простаивающих соединениях                                                                         |
| `reauthenticate_interval` | 60.0         | Через сколько секунд снова проверяются учётные данные соединения                                                              |
| `audit_interval`          | 0            | Секунды между [аудитами](#finding-changes-nobody-has-reported), пока клиенты подключены. 0 отключает их.                      |
| `audit_repair`            | `False`      | Такой аудит создаёт новую версию для того, что нашёл. Если вызываете его сами: `audit(repair=True)`                           |
| `on_event`                |              | Получает каждую метрику                                                                                                       |

**После восстановления базы данных из резервной копии** вызовите `await sync.rotate_epoch()`. Иначе ревизии повторятся с
другим содержимым, и клиенты не смогут этого заметить.
