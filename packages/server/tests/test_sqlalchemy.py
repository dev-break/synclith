from __future__ import annotations

import asyncio
import contextlib
import re
import subprocess
import sys
import threading
from collections.abc import Callable
from pathlib import Path

import pytest
from sqlalchemy import Engine, create_engine, delete, insert, select, text, update
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import Session, sessionmaker

from synclith import StaleReferenceError, Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, postgres_triggers, track

from .conftest import ALICE, BOB, EVE, Base, Country, Department, Inbox, Region, User


@pytest.fixture
def sync(engine: Engine, sessions: sessionmaker[Session]) -> Synclith[User]:
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    return build(store, sessions)


def build(store: SQLAlchemyVersionStore, sessions: sessionmaker[Session]) -> Synclith[User]:
    sync: Synclith[User] = Synclith(
        store, identify=lambda user: f"{user.org}:{user.id}", poll_interval=0.02
    )

    @sync.dataset("countries")
    def countries() -> list[dict]:
        with sessions() as session:
            rows = session.scalars(select(Country).order_by(Country.code))
            return [{"code": row.code, "name": row.name} for row in rows]

    @sync.dataset("departments", partition=lambda user: user.org)
    def departments(view) -> list[str]:
        with sessions() as session:
            return list(
                session.scalars(select(Department.name).where(Department.org_id == view.partition))
            )

    return sync


async def revision(sync: Synclith[User], name: str, user: User = ALICE) -> int:
    return int((await sync.versions(user))[name].rsplit(".", 1)[1])


# -- Transactions --------------------------------------------------------------------------


async def test_version_and_data_commit_together(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
        session.flush()
        sync.bump("countries", tx=session)
        session.commit()
    assert await revision(sync, "countries") == 1
    assert b"Kazakhstan" in await sync.sync(ALICE, {"countries": None})


async def test_rolled_back_change_leaves_no_trace(
    sync: Synclith[User], sessions: sessionmaker[Session], inbox: Callable[[], Inbox]
) -> None:
    box = inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        with sessions() as session:
            session.add(Country(code="XX", name="Nowhere"))
            sync.bump("countries", tx=session)
            session.rollback()
        sync.nudge()
        assert await box.silence() == []
    assert await revision(sync, "countries") == 0


async def test_open_transaction_is_not_announced_until_it_commits(
    sync: Synclith[User], sessions: sessionmaker[Session], inbox: Callable[[], Inbox]
) -> None:
    box = inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        with sessions() as session:
            session.add(Country(code="KZ", name="Kazakhstan"))
            session.flush()
            sync.bump("countries", tx=session)
            sync.nudge()
            assert await box.silence(0.15) == []
            session.commit()
        assert set((await box.next("changed"))["versions"]) == {"countries"}


def test_bumping_outside_of_a_transaction_is_refused(sync: Synclith[User]) -> None:
    with pytest.raises(TypeError, match="committed together"):
        sync.bump("countries")


async def test_concurrent_transactions_never_share_a_revision(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    def work() -> None:
        for _ in range(10):
            with sessions.begin() as session:
                sync.bump("countries", tx=session)

    threads = [threading.Thread(target=work) for _ in range(6)]
    for thread in threads:
        thread.start()
    await asyncio.to_thread(lambda: [thread.join() for thread in threads])
    assert await revision(sync, "countries") == 60


async def test_revisions_survive_a_restart(
    engine: Engine, sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        sync.bump("countries", tx=session)
    before = await sync.versions(ALICE)
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    assert await build(store, sessions).versions(ALICE) == before


# -- Critical operations -------------------------------------------------------------------


async def test_reference_data_cannot_change_under_a_running_operation(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    """The change has to wait for the operation that checked the version, or fail."""
    versions = await sync.versions(ALICE)
    order: list[str] = []
    checked, release = threading.Event(), threading.Event()

    def operation() -> None:
        with sessions.begin() as session:
            sync.require_current(ALICE, versions, datasets=["countries"], tx=session)
            checked.set()
            release.wait(5)
            order.append("operation")

    def change() -> None:
        checked.wait(5)
        with sessions.begin() as session:
            sync.bump("countries", tx=session)
            order.append("change")

    threads = [threading.Thread(target=operation), threading.Thread(target=change)]
    for thread in threads:
        thread.start()
    await asyncio.sleep(0.2)
    assert order == []
    release.set()
    await asyncio.to_thread(lambda: [thread.join() for thread in threads])
    assert order == ["operation", "change"]


async def test_operation_waits_for_an_uncommitted_change_and_then_rejects(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    versions = await sync.versions(ALICE)
    with sessions() as session:
        sync.bump("countries", tx=session)

        def operation() -> str:
            with sessions.begin() as other:
                try:
                    sync.require_current(ALICE, versions, datasets=["countries"], tx=other)
                except StaleReferenceError:
                    return "rejected"
            return "accepted"

        running = asyncio.create_task(asyncio.to_thread(operation))
        await asyncio.sleep(0.2)
        assert not running.done()
        session.commit()
    assert await running == "rejected"


# -- Automatic tracking --------------------------------------------------------------------


@pytest.fixture
def tracked(sync: Synclith[User], sessions: sessionmaker[Session]) -> Synclith[User]:
    track(sync, sessions, {Country: "countries", Department: ("departments", "org_id")})
    return sync


async def test_tracks_insert_update_and_delete(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.add(Country(code="KZ", name="Kazakstan"))
    assert await revision(tracked, "countries") == 1
    with sessions.begin() as session:
        session.get_one(Country, "KZ").name = "Kazakhstan"
    assert await revision(tracked, "countries") == 2
    with sessions.begin() as session:
        session.delete(session.get_one(Country, "KZ"))
    assert await revision(tracked, "countries") == 3


async def test_one_transaction_is_one_revision(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        for code in ("KZ", "DE", "FR"):
            session.add(Country(code=code, name=code))
            session.flush()
    assert await revision(tracked, "countries") == 1


async def test_assigning_the_same_value_is_not_a_change(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
    with sessions.begin() as session:
        country = session.get_one(Country, "KZ")
        country.name = "Kazakhstan"
    assert await revision(tracked, "countries") == 1


async def test_tracks_partitions_including_moves(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.add(Department(id=1, org_id="acme", name="HQ"))
    assert await revision(tracked, "departments", ALICE) == 1
    assert await revision(tracked, "departments", EVE) == 0
    with sessions.begin() as session:
        session.get_one(Department, 1).org_id = "globex"
    assert await revision(tracked, "departments", ALICE) == 2
    assert await revision(tracked, "departments", EVE) == 1


async def test_tracks_bulk_statements(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.execute(insert(Country), [{"code": "KZ", "name": "a"}, {"code": "DE", "name": "b"}])
    with sessions.begin() as session:
        session.execute(update(Country).values(name="c"))
    with sessions.begin() as session:
        session.execute(delete(Country))
    assert await revision(tracked, "countries") == 3
    with sessions.begin() as session:
        session.execute(update(Department).values(name="renamed"))
    assert await revision(tracked, "departments", ALICE) == 1
    assert await revision(tracked, "departments", EVE) == 1


async def test_tracking_ignores_rollbacks(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
        session.flush()
        session.rollback()
        session.commit()
    assert await revision(tracked, "countries") == 0


async def test_tracking_inside_savepoints(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session, session.begin_nested():
        session.add(Country(code="KZ", name="Kazakhstan"))
    assert await revision(tracked, "countries") >= 1


async def test_rolled_back_savepoint_keeps_earlier_changes(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    """The usual "insert, ignore IntegrityError" pattern after another change."""
    with sessions.begin() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
        with pytest.raises(IntegrityError), session.begin_nested():
            session.connection().execute(text("INSERT INTO countries VALUES ('KZ', 'again')"))
    assert await revision(tracked, "countries") == 1


async def test_bump_survives_the_rollback_of_an_enclosing_savepoint(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
        outer = session.begin_nested()
        with session.begin_nested():
            session.add(Country(code="DE", name="Germany"))
        outer.rollback()
    assert await revision(tracked, "countries") == 1


async def test_moving_an_expired_row_changes_the_partition_it_leaves(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions() as session:
        department = Department(id=1, org_id="acme", name="HQ")
        session.add(department)
        session.commit()  # Expires the attributes, so the old value is not in memory.
        department.org_id = "globex"
        session.commit()
    assert await revision(tracked, "departments", ALICE) == 2
    assert await revision(tracked, "departments", EVE) == 1


async def test_rows_without_a_partition_change_every_partition(
    tracked: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        session.add(Department(id=1, org_id=None, name="Shared"))
    assert await revision(tracked, "departments", ALICE) == 1
    assert await revision(tracked, "departments", EVE) == 1


async def test_inherited_rows_belong_to_the_datasets_of_all_their_classes(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    sync.register("regions", list)
    track(sync, sessions, {Country: "countries", Region: "regions"})
    with sessions.begin() as session:
        session.add(Region(code="EU", name="Europe", members=27))
    assert await revision(sync, "countries") == 1
    assert await revision(sync, "regions") == 1


def test_memory_store_refuses_to_pretend_to_be_transactional(
    sessions: sessionmaker[Session],
) -> None:
    sync: Synclith[User] = Synclith(identify=lambda user: user.id)
    sync.register("countries", list)
    with pytest.raises(TypeError, match="takes part in transactions"):
        track(sync, sessions, {Country: "countries"})
    with sessions() as session, pytest.raises(TypeError, match="cannot join a transaction"):
        sync.bump("countries", tx=session)


async def test_checks_and_changes_lock_in_the_same_order(
    engine: Engine, sessions: sessionmaker[Session]
) -> None:
    """Names that Python and a linguistic collation sort differently."""
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    sync: Synclith[User] = Synclith(store, identify=lambda user: user.id)
    names = ["accountTypes", "accounts", "Zones", "areas"]
    for name in names:
        sync.register(name, list)
    failures: list[Exception] = []

    def work(change: bool) -> None:
        for _ in range(40):
            try:
                with sessions.begin() as session:
                    if change:
                        sync.bump(*names, tx=session)
                    else:
                        with contextlib.suppress(StaleReferenceError):
                            sync.require_current(ALICE, {}, datasets=names, tx=session)
            except OperationalError as error:
                failures.append(error)

    threads = [threading.Thread(target=work, args=(index % 2 == 0,)) for index in range(6)]
    for thread in threads:
        thread.start()
    await asyncio.to_thread(lambda: [thread.join() for thread in threads])
    assert failures == []


async def test_checks_and_changes_lock_in_the_same_order_while_rows_are_missing(
    engine: Engine, sessions: sessionmaker[Session]
) -> None:
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    failures: list[Exception] = []

    def run(sync: Synclith[User], names: list[str], change: bool, start: threading.Barrier) -> None:
        start.wait(5)
        try:
            with sessions.begin() as session:
                if change:
                    sync.bump(*names, tx=session)
                else:
                    with contextlib.suppress(StaleReferenceError):
                        sync.require_current(ALICE, {}, datasets=names, tx=session)
        except OperationalError as error:
            failures.append(error)

    for index in range(25):
        sync: Synclith[User] = Synclith(store, identify=lambda user: user.id)
        names = [f"{letter}{index}" for letter in "abcdef"]
        for name in names:
            sync.register(name, list)
        # Only the first one has ever changed.
        with sessions.begin() as session:
            sync.bump(names[0], tx=session)
        start = threading.Barrier(4)
        threads = [
            threading.Thread(target=run, args=(sync, names, number % 2 == 0, start))
            for number in range(4)
        ]
        for thread in threads:
            thread.start()
        await asyncio.to_thread(lambda running=threads: [thread.join() for thread in running])
    assert failures == []


def test_several_processes_can_create_the_tables_at_the_same_moment(engine: Engine) -> None:
    for index in range(10):
        start = threading.Barrier(4)
        failures: list[Exception] = []

        def create(prefix: str, start: threading.Barrier, failures: list[Exception]) -> None:
            store = SQLAlchemyVersionStore(engine, prefix=prefix)
            start.wait(5)
            try:
                store.create_tables()
            except Exception as error:
                failures.append(error)

        if engine.dialect.name == "sqlite":
            pytest.skip("SQLite has one writer at a time, and its own way to wait for it")
        threads = [
            threading.Thread(target=create, args=(f"s{index}_", start, failures)) for _ in range(4)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        assert failures == []


def test_triggers_have_names_of_their_own_however_long_the_name_of_the_table_is() -> None:
    store = SQLAlchemyVersionStore(create_engine("sqlite://"))
    for table in ("справочник_подразделений_компании", "таблица", "a" * 60):
        statements = postgres_triggers(store, table, "d", partition_column="org")
        names = [re.match(r'CREATE TRIGGER "?([^" ]+)', sql) for sql in statements]
        found = [name[1] for name in names if name]
        assert len({name.encode()[:63] for name in found}) == 4
        assert all(len(name.encode()) <= 63 for name in found)


async def test_tracked_commit_notifies_connected_clients(
    tracked: Synclith[User], sessions: sessionmaker[Session], inbox: Callable[[], Inbox]
) -> None:
    box = inbox()
    async with tracked.connect(BOB, box.send):
        await box.next("ready")

        def commit_in_worker_thread() -> None:
            with sessions.begin() as session:
                session.add(Country(code="KZ", name="Kazakhstan"))

        await asyncio.to_thread(commit_in_worker_thread)
        assert set((await box.next("changed"))["versions"]) == {"countries"}


def test_tracking_validates_its_configuration(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with pytest.raises(KeyError):
        track(sync, sessions, {Country: "typo"})
    with pytest.raises(ValueError, match="no column attribute"):
        track(sync, sessions, {Department: ("departments", "tenant")})


# -- Several application processes ---------------------------------------------------------


async def test_changes_reach_clients_of_other_instances(
    engine: Engine, sessions: sessionmaker[Session], inbox: Callable[[], Inbox]
) -> None:
    """Two independent Synclith objects stand in for two processes sharing a database."""
    stores = [SQLAlchemyVersionStore(engine) for _ in range(2)]
    for store in stores:
        store.create_tables()
    writer, reader = (build(store, sessions) for store in stores)
    box = inbox()
    async with reader.connect(ALICE, box.send):
        await box.next("ready")
        with sessions.begin() as session:
            writer.bump("countries", tx=session)
        message = await box.next("changed")
        assert message["versions"] == {"countries": (await writer.versions(ALICE))["countries"]}
        with sessions.begin() as session:
            writer.access_changed("acme:alice", tx=session)
        await box.next("manifest")


# -- PostgreSQL triggers -------------------------------------------------------------------


async def test_triggers_catch_changes_made_outside_of_the_application(
    engine: Engine, sync: Synclith[User]
) -> None:
    if engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL only")
    store = sync.store
    assert isinstance(store, SQLAlchemyVersionStore)
    with engine.begin() as connection:
        for statement in [
            *postgres_triggers(store, "countries", "countries"),
            *postgres_triggers(store, "departments", "departments", partition_column="org_id"),
        ]:
            connection.exec_driver_sql(statement)

    def execute(sql: str) -> None:
        with engine.begin() as connection:
            connection.execute(text(sql))

    execute("INSERT INTO countries VALUES ('KZ', 'a'), ('DE', 'b')")
    assert await revision(sync, "countries") == 1
    execute("INSERT INTO departments VALUES (1, 'acme', 'HQ'), (2, 'acme', 'Lab')")
    assert (await revision(sync, "departments"), await revision(sync, "departments", EVE)) == (1, 0)
    execute("UPDATE departments SET org_id = 'globex' WHERE id = 2")
    assert (await revision(sync, "departments"), await revision(sync, "departments", EVE)) == (2, 1)
    execute("DELETE FROM departments WHERE org_id = 'globex'")
    assert (await revision(sync, "departments"), await revision(sync, "departments", EVE)) == (2, 2)
    execute("TRUNCATE departments")
    assert (await revision(sync, "departments"), await revision(sync, "departments", EVE)) == (3, 3)
    execute("INSERT INTO departments VALUES (9, NULL, 'Shared'), (10, 'acme', 'HQ')")
    assert (await revision(sync, "departments"), await revision(sync, "departments", EVE)) == (5, 4)

    with engine.connect() as connection:
        connection.execute(text("DELETE FROM countries"))
        connection.rollback()
    assert await revision(sync, "countries") == 1


# -- Async engines and configuration -------------------------------------------------------


async def test_async_engine(tmp_path: Path, inbox: Callable[[], Inbox]) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'async.db'}")
    store = SQLAlchemyVersionStore(engine)
    await store.create_tables_async()
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    class SyncSession(Session):
        pass

    factory = async_sessionmaker(engine, sync_session_class=SyncSession)
    sync: Synclith[User] = Synclith(store, identify=lambda user: user.id, poll_interval=0.02)
    sync.register("countries", lambda: [])
    track(sync, SyncSession, {Country: "countries"})
    box = inbox()
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        async with factory.begin() as session:
            session.add(Country(code="KZ", name="Kazakhstan"))
        await box.next("changed")
        async with factory.begin() as session:
            await session.run_sync(lambda s: sync.bump("countries", tx=s))
        await box.next("changed")
    assert await revision(sync, "countries") == 2
    async with AsyncSession(engine) as session:
        with pytest.raises(TypeError, match="run_sync"):
            sync.bump("countries", tx=session)
    await sync.rotate_epoch()
    await engine.dispose()


def test_sync_engines_do_not_need_greenlet() -> None:
    code = "import sys; sys.modules['greenlet'] = None; import synclith.sqlalchemy"
    subprocess.run([sys.executable, "-c", code], check=True)


def test_unverified_databases_are_rejected() -> None:
    engine = create_engine("sqlite://")
    engine.dialect.name = "mysql"
    with pytest.raises(NotImplementedError, match="mysql"):
        SQLAlchemyVersionStore(engine)


async def test_missing_tables_fail_loudly(tmp_path: Path) -> None:
    store = SQLAlchemyVersionStore(create_engine(f"sqlite:///{tmp_path / 'empty.db'}"))
    with pytest.raises(OperationalError):
        await store.read({"*"})


async def test_more_partitions_than_fit_into_one_query(
    sync: Synclith[User], sessions: sessionmaker[Session]
) -> None:
    with sessions.begin() as session:
        sync.bump("departments", partition="acme", tx=session)
    snapshot = await sync.store.read({"*", "=acme", *(f"=org{index}" for index in range(2000))})
    assert snapshot.revision("departments", "acme") == 1
