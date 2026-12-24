"""SQLAlchemy version store and automatic change tracking.

The version table lives in the same database as the reference data. A revision is
increased by the transaction that changes the data, which makes the two consistent by
construction and turns the table into a compact outbox: whatever is committed there still
has to be announced, whatever is not does not exist.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
from collections.abc import Awaitable, Callable, Collection, Iterable, Mapping
from typing import TYPE_CHECKING, Any, TypeGuard

from sqlalchemy import (
    BigInteger,
    Column,
    Connection,
    DateTime,
    Engine,
    MetaData,
    String,
    Table,
    and_,
    event,
    func,
    inspect,
    select,
)
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Session, SessionTransaction, attributes

from .listen import DRIVERS, listen
from .store import MemoryVersionStore, RevisionKey, Snapshot, new_epoch, partition_key

if TYPE_CHECKING:
    # Importing the asyncio extension fails when greenlet is not installed, which is the
    # normal situation for applications that only use sync engines.
    from sqlalchemy.ext.asyncio import AsyncEngine

    from .core import Synclith

#: SQLite allows 32766 bound parameters, PostgreSQL 65535. Beyond this many partitions a
#: full scan of the (small) table is cheaper than a huge IN list anyway.
MAX_PARTITIONS_IN_QUERY = 500


class SQLAlchemyVersionStore:
    """Keeps revisions in two small tables next to the application's data.

    Supports PostgreSQL and SQLite. Other databases are rejected at construction, because
    their upsert and locking semantics have not been verified.

    Args:
        engine: Sync or async engine used for reads outside of your transactions.
        metadata: Pass your own ``MetaData`` to manage the tables with Alembic.
        schema: Optional database schema for the tables.
        prefix: Table name prefix.
        notify: Tell other processes about a change with ``NOTIFY`` of PostgreSQL, and hear of
            theirs with ``LISTEN``, instead of waiting for the next poll. Takes one more
            connection per process while clients are connected. All processes need it.
    """

    #: Only there with ``notify=True``.
    listen: Callable[[Callable[[], None]], Awaitable[None]]

    def __init__(
        self,
        engine: Engine | AsyncEngine,
        *,
        metadata: MetaData | None = None,
        schema: str | None = None,
        prefix: str = "synclith_",
        notify: bool = False,
    ) -> None:
        if engine.dialect.name not in ("postgresql", "sqlite"):
            raise NotImplementedError(
                f"SQLAlchemyVersionStore supports PostgreSQL and SQLite, not {engine.dialect.name}"
            )
        self._engine = engine
        self.metadata = metadata if metadata is not None else MetaData()
        self.versions = Table(
            f"{prefix}versions",
            self.metadata,
            Column("partition", String(200), primary_key=True),
            Column("dataset", String(200), primary_key=True),
            Column("revision", BigInteger, nullable=False),
            Column(
                "changed_at", DateTime(timezone=True), nullable=False, server_default=func.now()
            ),
            schema=schema,
        )
        self.meta = Table(
            f"{prefix}meta",
            self.metadata,
            Column("key", String(50), primary_key=True),
            Column("value", String(200), nullable=False),
            schema=schema,
        )
        if notify and (engine.dialect.name != "postgresql" or engine.dialect.driver not in DRIVERS):
            raise NotImplementedError(
                f"notify=True needs PostgreSQL and one of the drivers {', '.join(DRIVERS)}, not "
                f"{engine.dialect.name}+{engine.dialect.driver}"
            )
        if notify and len(self.versions.name.encode()) > 63:
            raise ValueError("The name of a channel may have 63 bytes. Use a shorter prefix")
        #: Where changes are announced, if they are.
        self.channel: str | None = self.versions.name if notify else None
        if notify:
            self.listen = functools.partial(listen, engine, self.versions.name)

    # -- Setup -------------------------------------------------------------------------

    def create_tables(self) -> None:
        """Create the tables if they are missing. For migrations, use ``metadata`` instead."""
        if _is_async(self._engine):
            raise TypeError("Use 'await store.create_tables_async()' with an async engine")
        assert isinstance(self._engine, Engine)  # noqa: S101
        with self._engine.begin() as connection:
            self._create(connection)

    async def create_tables_async(self) -> None:
        if not _is_async(self._engine):
            raise TypeError("Use 'store.create_tables()' with a sync engine")
        async with self._engine.begin() as connection:
            await connection.run_sync(self._create)

    def _create(self, connection: Connection) -> None:
        if connection.dialect.name == "postgresql":
            # Several processes may start at the same moment. Checking whether a table exists
            # and creating it are two steps, and PostgreSQL would refuse all but one of them.
            # The name of the lock is the same in the library for Node.js.
            schema = f'"{self.meta.schema}".' if self.meta.schema else ""
            lock = func.pg_advisory_xact_lock(func.hashtext(f'{schema}"{self.meta.name}"'))
            connection.execute(select(lock))
        self.metadata.create_all(connection, tables=[self.versions, self.meta])
        self._ensure_epoch(connection)

    def _ensure_epoch(self, connection: Connection) -> None:
        connection.execute(
            self._insert(connection, self.meta)
            .values(key="epoch", value=new_epoch())
            .on_conflict_do_nothing()
        )

    @staticmethod
    def _insert(connection: Connection, table: Table) -> Any:
        dialect = postgresql if connection.dialect.name == "postgresql" else sqlite
        return dialect.insert(table)

    # -- Reads -------------------------------------------------------------------------

    async def read(self, partitions: Collection[str]) -> Snapshot:
        if _is_async(self._engine):
            async with self._engine.connect() as connection:
                snapshot = await connection.run_sync(self._read, partitions)
                if snapshot is None:
                    await connection.run_sync(self._ensure_epoch)
                    snapshot = await connection.run_sync(self._read, partitions)
                    await connection.commit()
        else:
            snapshot = await asyncio.to_thread(self._read_sync, partitions)
        return _require(snapshot)

    def _read_sync(self, partitions: Collection[str]) -> Snapshot | None:
        assert isinstance(self._engine, Engine)  # noqa: S101
        with self._engine.connect() as connection:
            snapshot = self._read(connection, partitions)
            if snapshot is None:
                self._ensure_epoch(connection)
                snapshot = self._read(connection, partitions)
                connection.commit()
        return snapshot

    def _read(self, connection: Connection, partitions: Collection[str]) -> Snapshot | None:
        """Read the epoch and the revisions with one statement, hence from one snapshot."""
        condition = self.versions.c.revision > 0
        if len(partitions) <= MAX_PARTITIONS_IN_QUERY:
            condition = and_(condition, self.versions.c.partition.in_(sorted(partitions)))
        rows = connection.execute(
            select(
                self.meta.c.value,
                self.versions.c.partition,
                self.versions.c.dataset,
                self.versions.c.revision,
            )
            .select_from(self.meta.outerjoin(self.versions, condition))
            .where(self.meta.c.key == "epoch")
        ).all()
        if not rows:
            return None
        return Snapshot(
            rows[0][0], {(row[1], row[2]): row[3] for row in rows if row[1] is not None}
        )

    def read_locked(
        self, partitions: Collection[str], datasets: Collection[str], tx: Any
    ) -> Snapshot:
        connection = _connection(tx)
        # Same order as in bump().
        keys = [(partition, name) for partition in sorted(partitions) for name in sorted(datasets)]
        # On SQLite, writing takes the write lock of the database before anything is read. That
        # is all it needs.
        if connection.dialect.name == "sqlite":
            self._add_missing(connection, keys)
        elif self._count(connection, keys) == len(keys):
            self._share(connection, keys)
        else:
            # A row that does not exist cannot be locked, so this makes sure it does. New rows
            # are locked as well. Creating all of them first would break the order in which
            # bump() takes its locks, and the two could wait for each other. So it goes one by
            # one, until every row exists.
            for key in keys:
                self._add_missing(connection, [key])
                self._share(connection, [key])
        snapshot = self._read(connection, partitions)
        if snapshot is None:
            self._ensure_epoch(connection)
            snapshot = self._read(connection, partitions)
        return _require(snapshot)

    def _add_missing(self, connection: Connection, keys: list[RevisionKey]) -> None:
        if keys:
            rows = [{"partition": key[0], "dataset": key[1], "revision": 0} for key in keys]
            insert = self._insert(connection, self.versions).values(rows)
            connection.execute(insert.on_conflict_do_nothing())

    def _among(self, keys: list[RevisionKey]) -> Any:
        return and_(
            self.versions.c.partition.in_(sorted({partition for partition, _ in keys})),
            self.versions.c.dataset.in_(sorted({dataset for _, dataset in keys})),
        )

    def _count(self, connection: Connection, keys: list[RevisionKey]) -> int:
        query = select(func.count()).select_from(self.versions).where(self._among(keys))
        return int(connection.execute(query).scalar_one())

    def _share(self, connection: Connection, keys: list[RevisionKey]) -> None:
        # A linguistic collation would sort differently from Python, and from bump().
        order = [
            column.collate("C") for column in (self.versions.c.partition, self.versions.c.dataset)
        ]
        query = select(self.versions.c.revision).where(self._among(keys)).order_by(*order)
        connection.execute(query.with_for_update(read=True)).all()

    # -- Writes ------------------------------------------------------------------------

    def bump(self, keys: Iterable[RevisionKey], tx: Any) -> None:
        connection = _connection(tx)
        # The upsert takes a row lock that is held until commit. Concurrent changes to the
        # same dataset therefore commit in revision order. Sorting avoids deadlocks between
        # transactions that touch the same datasets in a different order.
        for partition, dataset in sorted(set(keys)):
            statement = self._insert(connection, self.versions).values(
                partition=partition, dataset=dataset, revision=1
            )
            connection.execute(
                statement.on_conflict_do_update(
                    index_elements=[self.versions.c.partition, self.versions.c.dataset],
                    set_={
                        "revision": self.versions.c.revision + 1,
                        "changed_at": func.now(),
                    },
                )
            )
        self._announce(connection)

    def _announce(self, connection: Connection) -> None:
        # PostgreSQL delivers it after the commit, once per transaction, and not at all after a
        # rollback.
        if self.channel is not None:
            connection.execute(select(func.pg_notify(self.channel, "")))

    async def bump_alone(self, keys: Iterable[RevisionKey]) -> None:
        """Increase revisions in a transaction of their own.

        Only for data that has been committed already. For everything else, the revision has
        to be part of the transaction that changes the data.
        """
        await self._transact(lambda connection: self.bump(keys, connection))

    async def rotate_epoch(self) -> str:
        epoch = new_epoch()
        statement = self.meta.update().where(self.meta.c.key == "epoch").values(value=epoch)

        def rotate(connection: Connection) -> None:
            self._ensure_epoch(connection)
            connection.execute(statement)
            self._announce(connection)

        await self._transact(rotate)
        return epoch

    async def _transact(self, work: Callable[[Connection], None]) -> None:
        engine = self._engine
        if _is_async(engine):
            async with engine.begin() as connection:
                await connection.run_sync(work)
            return

        def run() -> None:
            assert isinstance(engine, Engine)  # noqa: S101
            with engine.begin() as connection:
                work(connection)

        await asyncio.to_thread(run)

    # -- Transaction hooks ---------------------------------------------------------------

    def call_after_commit(self, tx: Any, callback: Callable[[], None]) -> bool:
        """Run ``callback`` once ``tx`` has committed. Returns whether that is possible.

        This only shortens the delay until the hub looks at the table. If the process dies
        between the commit and the callback, the next poll finds the change anyway.
        """
        if not isinstance(tx, Session):
            # Core connections have no after-commit hook. The regular poll picks it up.
            return True

        callbacks: list[Callable[[], None]] | None = tx.info.get(_CALLBACKS)
        if callbacks is None:
            callbacks = tx.info[_CALLBACKS] = []
            event.listen(tx, "after_commit", _run_callbacks)
            event.listen(tx, "after_soft_rollback", _drop_callbacks)
        callbacks.append(callback)
        return True


_CALLBACKS = "synclith_after_commit"


def _run_callbacks(session: Session) -> None:
    callbacks = session.info[_CALLBACKS]
    pending, callbacks[:] = list(callbacks), []
    for callback in pending:
        callback()


def _drop_callbacks(session: Session, previous: SessionTransaction) -> None:
    if not previous.nested:
        session.info[_CALLBACKS].clear()


def track(
    synclith: Synclith[Any],
    session_factory: Any,
    models: Mapping[type, str | tuple[str, str]],
) -> None:
    """Bump versions automatically when mapped objects change.

    ::

        track(sync, SessionLocal, {
            Country: "countries",
            Department: ("departments", "org_id"),  # partitioned by this attribute
        })

    Covers unit-of-work changes (``add``, attribute changes, ``delete``) and ORM-enabled
    ``insert()``, ``update()`` and ``delete()`` statements. Bulk statements on a partitioned
    model mark every partition as changed, because the affected rows are not known.

    Not covered: textual SQL, Core statements on tables, ``Session.bulk_*`` methods and
    writers outside of this application. Call ``sync.bump()`` there, or use a trigger.

    Args:
        session_factory: ``sessionmaker``, ``Session`` subclass or ``Session`` instance. For
            async sessions, pass the class given as ``sync_session_class``.
        models: Maps mapped classes to a dataset name, or to ``(dataset, attribute)`` when
            the dataset is partitioned by a column of the model.
    """
    info_key = f"synclith_pending_{id(synclith)}"

    def pending(session: Session) -> set[RevisionKey]:
        keys: set[RevisionKey] = session.info.setdefault(info_key, set())
        return keys

    def targets_of(cls: type) -> list[tuple[str, str | None]]:
        # With inheritance, a row can belong to the datasets of its parent classes as well.
        return [
            (target, None) if isinstance(target, str) else target
            for model, target in models.items()
            if issubclass(cls, model)
        ]

    def after_flush(session: Session, _context: Any) -> None:
        touched = [*session.new, *session.deleted]
        touched += [item for item in session.dirty if session.is_modified(item)]
        for item in touched:
            for dataset, attribute in targets_of(type(item)):
                if attribute is None:
                    pending(session).add((partition_key(None), dataset))
                    continue
                # A row that moves between partitions changes both of them. A row without a
                # partition is shared, so it changes all of them.
                history = attributes.get_history(item, attribute)
                for value in {*history.unchanged, *history.added, *history.deleted}:
                    partition = None if value is None else str(value)
                    pending(session).add((partition_key(partition), dataset))

    def on_execute(state: Any) -> None:
        if not (state.is_insert or state.is_update or state.is_delete):
            return
        mapper = state.bind_mapper
        for dataset, _attribute in targets_of(mapper.class_) if mapper is not None else ():
            pending(state.session).add((partition_key(None), dataset))

    def before_commit(session: Session) -> None:
        # Also called when a savepoint is released. Bumping there would be undone if an
        # enclosing savepoint is rolled back, although earlier changes may still commit.
        if session.in_nested_transaction():
            return
        # Bumping at the end keeps the version rows locked as briefly as possible.
        session.flush()
        keys = pending(session)
        if keys:
            synclith.store.bump(keys, session)
            synclith._after_commit(session)
            keys.clear()

    def after_rollback(session: Session, previous: SessionTransaction) -> None:
        # Rolling back a savepoint keeps what happened before it. Remembering too much only
        # costs a superfluous revision; forgetting would hide a change for good.
        if not previous.nested:
            pending(session).clear()

    def remember_old_value(*_args: Any) -> None:
        """Its registration with ``active_history`` is what matters, see below."""

    if isinstance(synclith.store, MemoryVersionStore):
        raise TypeError("track() needs a version store that takes part in transactions")
    for model, target in models.items():
        dataset = target if isinstance(target, str) else target[0]
        if dataset not in synclith.datasets:
            raise KeyError(f"Unknown dataset {dataset!r}")
        if not isinstance(target, str) and target[1] not in inspect(model).column_attrs:
            raise ValueError(f"{model.__name__} has no column attribute {target[1]!r}")
        if not isinstance(target, str):
            # Attributes expire after a commit. Without this, assigning a new partition would
            # not load the previous one, and the partition the row leaves would go unnoticed.
            event.listen(getattr(model, target[1]), "set", remember_old_value, active_history=True)

    event.listen(session_factory, "after_flush", after_flush)
    event.listen(session_factory, "do_orm_execute", on_execute)
    event.listen(session_factory, "before_commit", before_commit)
    event.listen(session_factory, "after_soft_rollback", after_rollback)


def postgres_triggers(
    store: SQLAlchemyVersionStore,
    table: str,
    dataset: str,
    *,
    partition_column: str | None = None,
    schema: str | None = None,
) -> list[str]:
    """DDL for PostgreSQL triggers that bump a dataset on every change to a table.

    Use it when a table is also written by other services, scripts or people. Like
    everything else, the bump belongs to the transaction that makes the change. Triggers
    fire once per statement, however many rows it affects.

    Do not combine triggers with :func:`track` for the same table. It would be harmless but
    count every change twice.

    Create them again after ``notify`` of the store has changed. The triggers announce changes
    themselves.
    """
    preparer = postgresql.dialect().identifier_preparer  # type: ignore[no-untyped-call]
    quote = preparer.quote
    qualified = f"{quote(schema)}.{quote(table)}" if schema else quote(table)
    versions = preparer.format_table(store.versions)
    # PostgreSQL truncates identifiers at 63 bytes, which could make long names collide.
    digest = hashlib.sha256(f"{schema}.{table}.{dataset}".encode()).hexdigest()[:8]
    start = table.encode()[:30].decode(errors="ignore")
    name = f"synclith_{start}_{digest}"
    literal = _literal(dataset)
    announce = f"\n  PERFORM pg_notify({_literal(store.channel)}, '');" if store.channel else ""

    def function(suffix: str, source: str) -> str:
        return f"""\
CREATE OR REPLACE FUNCTION {quote(name + suffix)}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO {versions} AS v ("partition", "dataset", "revision")
  {source}
  ON CONFLICT ("partition", "dataset")
  DO UPDATE SET revision = v.revision + 1, changed_at = now();{announce}
  RETURN NULL;
END $$"""

    def trigger(suffix: str, event_name: str, referencing: str = "") -> list[str]:
        trigger_name = quote(name + suffix)
        return [
            f"DROP TRIGGER IF EXISTS {trigger_name} ON {qualified}",
            f"CREATE TRIGGER {trigger_name} AFTER {event_name} ON {qualified} "
            f"{referencing} FOR EACH STATEMENT EXECUTE FUNCTION {trigger_name}()",
        ]

    everything = f"VALUES ('*', {literal}, 1)"
    if partition_column is None:
        suffix = "_any"
        return [
            function(suffix, everything),
            *trigger(suffix, "INSERT OR UPDATE OR DELETE OR TRUNCATE"),
        ]

    column = quote(partition_column)
    statements = [function("_truncate", everything), *trigger("_truncate", "TRUNCATE")]
    for event_name, tables in {
        "INSERT": {"NEW": "new_rows"},
        "UPDATE": {"OLD": "old_rows", "NEW": "new_rows"},
        "DELETE": {"OLD": "old_rows"},
    }.items():
        # Identifiers are quoted above and come from the developer, not from requests.
        union = " UNION ".join(
            f"SELECT {column} AS p FROM {alias}"  # noqa: S608
            for alias in tables.values()
        )
        source = (
            f"SELECT DISTINCT coalesce('=' || changed.p::text, '*') COLLATE \"C\", {literal}, 1 "  # noqa: S608
            f"FROM ({union}) AS changed ORDER BY 1"
        )
        referencing = "REFERENCING " + " ".join(
            f"{which} TABLE AS {alias}" for which, alias in tables.items()
        )
        suffix = f"_{event_name.lower()}"
        statements += [function(suffix, source), *trigger(suffix, event_name, referencing)]
    return statements


def _literal(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def _is_async(engine: Engine | AsyncEngine) -> TypeGuard[AsyncEngine]:
    return hasattr(engine, "sync_engine")


def _connection(tx: Any) -> Connection:
    if isinstance(tx, Session):
        return tx.connection()
    if isinstance(tx, Connection):
        return tx
    if hasattr(tx, "sync_session"):
        raise TypeError(
            "Pass the sync session: await session.run_sync(lambda s: sync.bump('name', tx=s))"
        )
    if hasattr(tx, "sync_connection"):
        raise TypeError(
            "Pass the sync connection: await conn.run_sync(lambda c: sync.bump('name', tx=c))"
        )
    raise TypeError(
        "Pass tx=<SQLAlchemy session or connection> so that the version is committed together "
        "with the data. A version that becomes visible before its data would make clients "
        "store old data under a new version."
    )


def _require(snapshot: Snapshot | None) -> Snapshot:
    if snapshot is None:
        raise RuntimeError("Synclith tables are missing their epoch. Call store.create_tables().")
    return snapshot
