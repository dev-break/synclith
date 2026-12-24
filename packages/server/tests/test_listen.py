"""Signals between processes. Polls are so rare here that only a signal can bring the news."""

from __future__ import annotations

import asyncio
import gc
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from typing import Any

import pytest
from sqlalchemy import Engine, create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from synclith import Synclith, hub, listen
from synclith.sqlalchemy import SQLAlchemyVersionStore, postgres_triggers

from .conftest import ALICE, POSTGRES_URL, Base, Inbox, User

MakeInbox = Callable[[], Inbox]
AnyEngine = Engine | AsyncEngine
MakeEngine = Callable[..., AnyEngine]

postgres = pytest.mark.postgres
pytestmark = pytest.mark.filterwarnings(
    "error::ResourceWarning", "error::pytest.PytestUnraisableExceptionWarning"
)
DRIVERS = ["psycopg", "psycopg2", "async psycopg", "async asyncpg"]


@pytest.fixture(autouse=True)
def nothing_is_left_open() -> Iterator[None]:
    yield
    # Drivers complain about a connection that nobody has closed, but only when it is collected.
    gc.collect()


@pytest.fixture
def schema() -> Iterator[str]:
    if POSTGRES_URL is None:
        pytest.skip("SYNCLITH_TEST_POSTGRES_URL is not set")
    name = f"listen_{uuid.uuid4().hex[:12]}"
    admin = create_engine(POSTGRES_URL)
    with admin.begin() as connection:
        connection.execute(text(f"CREATE SCHEMA {name}"))
    yield name
    with admin.begin() as connection:
        connection.execute(text(f"DROP SCHEMA {name} CASCADE"))
    admin.dispose()


@pytest.fixture
async def make_engine(schema: str) -> AsyncIterator[MakeEngine]:
    engines: list[AnyEngine] = []

    def make(driver: str = "psycopg", **options: Any) -> AnyEngine:
        kind, _, name = driver.rpartition(" ")
        url = make_url(POSTGRES_URL or "").set(drivername=f"postgresql+{name}")
        # The schema is the name of the application as well, to find its connections again.
        arguments: dict[str, Any] = (
            {"server_settings": {"search_path": schema, "application_name": schema}}
            if name == "asyncpg"
            else {"options": f"-csearch_path={schema} -capplication_name={schema}"}
        )
        create = create_async_engine if kind else create_engine
        engine = create(url, connect_args=arguments, **options)
        engines.append(engine)
        return engine

    yield make
    for engine in engines:
        # A poll may still be reading in its thread. What it returns to a pool that is gone would
        # not be closed by anybody.
        pool: Any = engine.pool
        await until(lambda pool=pool: pool.checkedout() == 0)
        if isinstance(engine, AsyncEngine):
            await engine.dispose()
        else:
            engine.dispose()


#: Channels belong to a database and not to a schema. Tests that run at the same moment would wake
#: each other up, which is harmless and yet makes counting difficult.
PREFIX = f"s{uuid.uuid4().hex[:8]}_"


def store_on(engine: AnyEngine, **options: Any) -> SQLAlchemyVersionStore:
    return SQLAlchemyVersionStore(engine, **{"notify": True, "prefix": PREFIX, **options})


async def build(engine: AnyEngine, **options: Any) -> Synclith[User]:
    store = store_on(engine, **options)
    if isinstance(engine, AsyncEngine):
        await store.create_tables_async()
    else:
        store.create_tables()
    sync: Synclith[User] = Synclith(store, identify=lambda user: user.id, poll_interval=60)
    sync.register("countries", lambda: [])
    return sync


async def bump(sync: Synclith[User], engine: Engine) -> str:
    """Commit a change as another process would. Returns the new version.

    Through the store alone: ``sync.bump()`` would wake up its own process without a signal.
    """

    def commit() -> None:
        with engine.begin() as connection:
            sync.store.bump([("*", "countries")], connection)

    await asyncio.to_thread(commit)
    return (await sync.versions(ALICE))["countries"]


def counter(sync: Synclith[User], name: str) -> float:
    return sync.metrics.snapshot().get(name, 0)


async def until(condition: Callable[[], Awaitable[bool] | bool]) -> None:
    async with asyncio.timeout(5):
        while True:
            result = condition()
            if result if isinstance(result, bool) else await result:
                return
            await asyncio.sleep(0.01)


async def listening(sync: Synclith[User]) -> None:
    """Wait for the first look as well. It would find a change without any signal."""
    await until(lambda: counter(sync, "signals") >= 1 and counter(sync, "polls") >= 1)


@pytest.fixture
async def writer(schema: str) -> AsyncIterator[Engine]:
    """The connection of somebody else, invisible for ``connections()``."""
    engine = create_engine(POSTGRES_URL or "", connect_args={"options": f"-csearch_path={schema}"})
    yield engine
    pool: Any = engine.pool
    await until(lambda: pool.checkedout() == 0)
    engine.dispose()


def connections(writer: Engine, schema: str, *, only_listening: bool = False) -> list[int]:
    condition = "AND query LIKE 'LISTEN%'" if only_listening else ""
    with writer.connect() as connection:
        rows = connection.execute(
            text(f"SELECT pid FROM pg_stat_activity WHERE application_name = :name {condition}"),
            {"name": schema},
        )
        return [row[0] for row in rows]


# -- Delivery -------------------------------------------------------------------------------


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_commit_elsewhere_is_announced_at_once(
    driver: str, make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    reading, box = await build(make_engine(driver)), inbox()
    async with reading.connect(ALICE, box.send):
        await box.next("ready")
        await listening(reading)
        for _ in range(3):
            version = await bump(reading, writer)
            assert (await box.next("changed"))["versions"] == {"countries": version}
    assert counter(reading, "listen_failures") == 0


@postgres
async def test_new_epoch_and_changed_permissions_are_announced(
    make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync, box = await build(make_engine()), inbox()
    store = store_on(writer)
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        await store.rotate_epoch()
        assert (await box.next("changed"))["versions"] == await sync.versions(ALICE)
        with writer.begin() as connection:
            store.bump([("@alice", "")], connection)
        await box.next("manifest")


@postgres
async def test_what_is_rolled_back_is_not_announced(
    make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync, box = await build(make_engine()), inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        before = counter(sync, "signals")
        with writer.connect() as connection:
            sync.store.bump([("*", "countries")], connection)
            connection.rollback()
        with writer.begin() as connection:
            savepoint = connection.begin_nested()
            sync.store.bump([("*", "countries")], connection)
            savepoint.rollback()
        assert await box.silence() == []
        assert counter(sync, "signals") == before


@postgres
@pytest.mark.parametrize("partition_column", [None, "org_id"])
async def test_triggers_announce_what_others_write(
    partition_column: str | None, make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync, box = await build(make_engine()), inbox()
    Base.metadata.create_all(writer)
    assert isinstance(sync.store, SQLAlchemyVersionStore)
    with writer.begin() as connection:
        for statement in postgres_triggers(
            sync.store, "departments", "countries", partition_column=partition_column
        ):
            connection.exec_driver_sql(statement)
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        with writer.begin() as connection:
            connection.execute(text("INSERT INTO departments VALUES (1, NULL, 'Finance')"))
        assert set((await box.next("changed"))["versions"]) == {"countries"}


@postgres
async def test_store_with_another_prefix_has_a_channel_of_its_own(
    make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync, box = await build(make_engine(), prefix=f'odd "{PREFIX}'), inbox()
    other = await build(writer)
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        before = counter(sync, "signals")
        await bump(other, writer)
        await box.silence()
        assert counter(sync, "signals") == before
        await bump(sync, writer)
        await box.next("changed")


@postgres
async def test_burst_of_commits_is_answered_with_a_few_polls(
    make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync, box = await build(make_engine()), inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        polls, began_at = counter(sync, "polls"), time.monotonic()
        store = store_on(writer)

        def many() -> None:
            for _ in range(150):
                with writer.begin() as connection:
                    store.bump([("*", "countries")], connection)

        await asyncio.to_thread(many)
        last = (await sync.versions(ALICE))["countries"]
        while (await box.next("changed"))["versions"]["countries"] != last:
            pass
        elapsed = time.monotonic() - began_at
        assert counter(sync, "polls") - polls <= elapsed / listen.SPACING + 3


class FakeEars:
    """A connection whose signals the test sends."""

    def __init__(self) -> None:
        self.news: asyncio.Queue[set[str]] = asyncio.Queue()
        self.sent: list[str] = []
        self.answers = True
        self.is_closed = False

    async def open(self, channels: tuple[str, ...]) -> None:
        assert channels[0] == "versions"

    async def send(self, channel: str) -> None:
        self.sent.append(channel)
        if self.answers:
            self.news.put_nowait({channel})

    async def hear(self, seconds: float) -> set[str]:
        try:
            async with asyncio.timeout(seconds):
                return await self.news.get()
        except TimeoutError:
            return set()

    async def close(self) -> None:
        self.is_closed = True


async def test_signal_that_arrives_during_a_check_is_not_lost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ears, looks = FakeEars(), 0
    monkeypatch.setattr(listen, "_ears", lambda _engine: ears)
    monkeypatch.setattr(listen, "CHECK_INTERVAL", 0.1)
    monkeypatch.setattr(listen, "SPACING", 0.0)

    def look() -> None:
        nonlocal looks
        looks += 1

    engine: Any = None
    listener = asyncio.create_task(listen.listen(engine, "versions", look))
    await until(lambda: looks == 1)
    ears.answers = False
    await until(lambda: len(ears.sent) == 2)
    ears.news.put_nowait({"versions"})
    await asyncio.sleep(0.02)
    assert looks == 1
    ears.answers = True
    ears.news.put_nowait({ears.sent[0]})
    await until(lambda: looks == 2)
    # Without news, further checks do not count as such.
    await until(lambda: len(ears.sent) >= 4)
    assert looks == 2
    listener.cancel()
    await asyncio.wait({listener})
    assert ears.is_closed


# -- Trouble --------------------------------------------------------------------------------


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_lost_connection_is_replaced_and_nothing_is_missed(
    driver: str,
    schema: str,
    make_engine: MakeEngine,
    writer: Engine,
    inbox: MakeInbox,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(hub, "FIRST_RETRY", 0.3)
    sync, box = await build(make_engine(driver)), inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        with writer.begin() as connection:
            for pid in connections(writer, schema, only_listening=True):
                connection.execute(text("SELECT pg_terminate_backend(:pid)"), {"pid": pid})
        await until(lambda: counter(sync, "listen_failures") == 1)
        # Nobody hears of this one. It is found when listening begins again.
        version = await bump(sync, writer)
        assert (await box.next("changed"))["versions"] == {"countries": version}
        version = await bump(sync, writer)
        assert (await box.next("changed"))["versions"] == {"countries": version}
    assert counter(sync, "listen_failures") == 1
    # One warning of ours is enough.
    assert [record.name for record in caplog.records] == ["synclith"]


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_pooler_that_swallows_signals_is_noticed(
    driver: str,
    make_engine: MakeEngine,
    inbox: MakeInbox,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(listen, "PATIENCE", 1.0)
    monkeypatch.setattr(hub, "FIRST_RETRY", 0.05)
    monkeypatch.setattr(listen.Inbox, "take", lambda _self: set())
    monkeypatch.setattr(listen.AsyncpgEars, "_on_notify", lambda *_: None)
    sync, box = await build(make_engine(driver)), inbox()
    async with sync.connect(ALICE, box.send):
        # On a slow machine, the first attempt may fail for another reason.
        await until(lambda: "PgBouncer" in caplog.text)
    assert counter(sync, "listen_failures") >= 1
    assert counter(sync, "signals") == 0


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_silent_connection_has_to_prove_that_it_is_alive(
    driver: str,
    make_engine: MakeEngine,
    writer: Engine,
    inbox: MakeInbox,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(listen, "CHECK_INTERVAL", 0.05)
    checks = 0
    check = listen._check

    async def counting(*arguments: Any) -> bool:
        nonlocal checks
        checks += 1
        return await check(*arguments)

    monkeypatch.setattr(listen, "_check", counting)
    sync, box = await build(make_engine(driver)), inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await until(lambda: checks >= 5)
        # Checks wake up nobody, and they do not hide anything either.
        assert counter(sync, "signals") == 1
        for _ in range(10):
            version = await bump(sync, writer)
            assert (await box.next("changed"))["versions"] == {"countries": version}
    assert counter(sync, "listen_failures") == 0


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_pool_of_the_application_keeps_its_size(
    driver: str, make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync = await build(make_engine(driver, pool_size=1, max_overflow=0, pool_timeout=1))
    box = inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await listening(sync)
        version = await bump(sync, writer)
        assert (await box.next("changed"))["versions"] == {"countries": version}


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_nothing_is_left_when_everybody_has_left(
    driver: str, schema: str, make_engine: MakeEngine, writer: Engine, inbox: MakeInbox
) -> None:
    sync = await build(make_engine(driver, pool_size=1, max_overflow=0))
    for moment in (0.0, 0.002, 0.01, 0.03, None):
        async with sync.connect(ALICE, inbox().send):
            # Also while it is still connecting.
            await (listening(sync) if moment is None else asyncio.sleep(moment))
    # What is in the pool stays there.
    await until(lambda: len(connections(writer, schema)) <= 1)
    await until(lambda: not _tasks() and not _threads())


def _tasks() -> list[str]:
    names = [task.get_name() for task in asyncio.all_tasks()]
    return [name for name in names if name.startswith("synclith-listener")]


def _threads() -> list[str]:
    return [t.name for t in threading.enumerate() if t.name.startswith("synclith-listener")]


@postgres
async def test_connection_that_comes_too_late_is_closed(
    schema: str,
    make_engine: MakeEngine,
    writer: Engine,
    inbox: MakeInbox,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(listen, "PATIENCE", 0.1)
    engine = make_engine(poolclass=None, pool_size=1, max_overflow=0)
    assert isinstance(engine, Engine)
    sync = await build(engine)
    # The only connection of the pool is in use for longer than anybody wants to wait.
    with engine.connect():
        async with sync.connect(ALICE, inbox().send):
            await until(lambda: counter(sync, "listen_failures") >= 1)
    assert "No connection to PostgreSQL was free to listen" in caplog.text
    await until(lambda: not _threads())
    await until(lambda: len(connections(writer, schema)) <= 1)


@postgres
@pytest.mark.parametrize("driver", DRIVERS)
async def test_check_takes_another_connection(
    driver: str, make_engine: MakeEngine, inbox: MakeInbox
) -> None:
    """PgBouncer in transaction mode returns what a connection sends to itself."""
    engine = make_engine(driver)
    sync = await build(engine)
    sent: list[str] = []
    target = engine.sync_engine if isinstance(engine, AsyncEngine) else engine
    event.listen(target, "before_cursor_execute", lambda *args: sent.append(str(args[2:4])))
    async with sync.connect(ALICE, inbox().send):
        await listening(sync)
    # The listener speaks to its connection directly. What is seen here went through the pool.
    assert len([statement for statement in sent if "synclith_check_" in statement]) == 1
    assert "LISTEN" not in "".join(sent)


@postgres
def test_interpreter_ends_although_nobody_has_stopped_the_loop(schema: str) -> None:
    """An event loop in a daemon thread, as in notebooks and in servers inside of tests."""
    script = f"""
import asyncio, threading, time
from sqlalchemy import create_engine
from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore

engine = create_engine({POSTGRES_URL!r}, connect_args={{"options": "-csearch_path={schema}"}})
store = SQLAlchemyVersionStore(engine, notify=True, prefix={PREFIX!r})
store.create_tables()
sync = Synclith(store, identify=str)

async def main():
    async def send(message): ...
    async with sync.connect("user", send):
        await asyncio.sleep(60)

threading.Thread(target=asyncio.run, args=(main(),), daemon=True).start()
while not sync.metrics.snapshot().get("signals"):
    time.sleep(0.01)
time.sleep(0.3)
"""
    began_at = time.monotonic()
    subprocess.run([sys.executable, "-c", script], check=True, timeout=25, capture_output=True)
    assert time.monotonic() - began_at < 15


# -- Without it -------------------------------------------------------------------------------


@postgres
async def test_nothing_is_announced_by_default(make_engine: MakeEngine, inbox: MakeInbox) -> None:
    engine = make_engine()
    assert isinstance(engine, Engine)
    statements: list[str] = []
    event.listen(engine, "before_cursor_execute", lambda *args: statements.append(args[2]))
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    sync: Synclith[User] = Synclith(store, identify=lambda user: user.id, poll_interval=0.02)
    sync.register("countries", lambda: [])
    box = inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        await bump(sync, engine)
        await box.next("changed")
        await store.rotate_epoch()
        await box.next("changed")
    assert "notify" not in "".join(statements).lower()
    assert "notify" not in "".join(postgres_triggers(store, "t", "d")).lower()
    assert counter(sync, "signals") == 0


def test_channel_has_a_name_that_postgresql_allows() -> None:
    engine = create_engine("postgresql+psycopg://nowhere/nothing")
    SQLAlchemyVersionStore(engine, notify=True, prefix="x" * 55)
    with pytest.raises(ValueError, match="63 bytes"):
        SQLAlchemyVersionStore(engine, notify=True, prefix="x" * 56)


def test_only_postgresql_can_do_it() -> None:
    with pytest.raises(NotImplementedError, match="needs PostgreSQL"):
        SQLAlchemyVersionStore(create_engine("sqlite://"), notify=True)
