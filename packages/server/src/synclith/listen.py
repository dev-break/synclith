"""Hears of commits in other processes through ``LISTEN`` and ``NOTIFY`` of PostgreSQL.

A signal says nothing but "look at the versions". Whatever happens to it, the versions are still
in their table, and the regular poll finds them. So nothing here has to be reliable, only honest
about not working.
"""

from __future__ import annotations

import asyncio
import contextlib
import secrets
import selectors
import socket
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING, Any, Protocol, TypeVar

from sqlalchemy import Engine, func, select

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

T = TypeVar("T")

#: Drivers of SQLAlchemy that hand over notifications.
DRIVERS = ("psycopg", "psycopg2", "asyncpg")

#: Seconds without a signal until the connection has to prove that it still delivers them.
CHECK_INTERVAL = 30.0
#: Seconds for everything that should take milliseconds.
PATIENCE = 10.0
#: Seconds that the thread of a synchronous driver waits without a break. The interpreter cannot
#: end earlier if nobody has stopped the event loop properly.
SLICE = 1.0
#: Seconds between two signals. Many commits in a row are answered with a few looks.
SPACING = 0.1


class Ears(Protocol):
    """One connection that listens, whatever the driver."""

    async def open(self, channels: tuple[str, ...]) -> None: ...

    async def send(self, channel: str) -> None:
        """Send a signal through another connection, one of the pool, as others do."""
        ...

    async def hear(self, seconds: float) -> set[str]:
        """Channels on which something has arrived, or none after the given time."""
        ...

    async def close(self) -> None: ...


async def listen(engine: Engine | AsyncEngine, channel: str, changed: Callable[[], None]) -> None:
    """Call ``changed`` after every signal, and once as soon as signals arrive.

    Runs until it is cancelled. Raises if signals do not arrive, or no longer.
    """
    ears = _ears(engine)
    # A channel of its own. Others must not be woken up by the check.
    own = f"synclith_check_{secrets.token_hex(8)}"
    opening = asyncio.create_task(ears.open((channel, own)), name="synclith-listener-opening")
    try:
        async with _patience("No connection to PostgreSQL was free to listen"):
            await asyncio.shield(opening)
        await _check(ears, own)
        while True:
            # Also after a check: what arrives during one is not looked at.
            changed()
            await asyncio.sleep(SPACING)
            while channel not in (heard := await ears.hear(CHECK_INTERVAL)):
                if not heard and await _check(ears, own, channel):
                    break
    finally:
        await _finish(ears, opening)


async def _finish(ears: Ears, opening: asyncio.Task[None]) -> None:
    try:
        # Drivers that are interrupted while they connect may leave a connection behind that
        # nobody closes. So this comes to an end first, even if everybody has left.
        done, _ = await asyncio.wait({opening}, timeout=PATIENCE)
        if done and not opening.cancelled():
            opening.exception()  # Whoever was waiting has seen it, or has left.
    finally:
        # Also if the event loop is about to end and cancels everything once more.
        opening.cancel()
        with contextlib.suppress(Exception):
            async with asyncio.timeout(PATIENCE):
                await ears.close()


async def _check(ears: Ears, own: str, channel: str | None = None) -> bool:
    """Send a signal to ourselves. Returns whether another one came meanwhile.

    It has to take the way of all others. PgBouncer in transaction mode returns what a connection
    sends to itself, and loses the rest.
    """
    came = False
    async with _patience("PostgreSQL does not answer, or no connection is free to ask it"):
        await ears.send(own)
    async with _patience(
        "PostgreSQL accepts LISTEN on this connection but delivers nothing. A pooler in between, "
        "such as PgBouncer in transaction mode, has this effect"
    ):
        while own not in (heard := await ears.hear(PATIENCE)):
            came = came or channel in heard
    return came or channel in heard


@contextlib.asynccontextmanager
async def _patience(problem: str) -> AsyncIterator[None]:
    try:
        async with asyncio.timeout(PATIENCE):
            yield
    except TimeoutError as error:
        raise ConnectionError(problem) from error


def _ears(engine: Engine | AsyncEngine) -> Ears:
    if isinstance(engine, Engine):
        return BlockingEars(engine)
    return AsyncpgEars(engine) if engine.dialect.driver == "asyncpg" else PsycopgEars(engine)


def _quote(channel: str) -> str:
    return '"' + channel.replace('"', '""') + '"'


class Inbox:
    """Channels on which something has arrived, for psycopg and psycopg2."""

    def __init__(self, raw: Any) -> None:
        self._raw = raw
        self._heard: set[str] = set()
        if hasattr(raw, "add_notify_handler"):
            # Called for whatever arrives together with the answer to a statement.
            raw.add_notify_handler(lambda notify: self._heard.add(notify.channel))

    def take(self) -> set[str]:
        """Read what the network has delivered, without waiting. Raises if the end is gone."""
        if hasattr(self._raw, "pgconn"):
            self._raw.pgconn.consume_input()
            while (notify := self._raw.pgconn.notifies()) is not None:
                self._heard.add(notify.relname.decode())
        else:
            self._raw.poll()
            self._heard.update(notify.channel for notify in self._raw.notifies)
            self._raw.notifies.clear()
        heard, self._heard = self._heard, set()
        return heard


class BlockingEars:
    """For synchronous engines, with psycopg or psycopg2.

    Everything runs in one thread that belongs to this connection. One of the default executor
    would be missing for loaders, and an event loop on Windows cannot watch a connection.
    """

    def __init__(self, engine: Engine) -> None:
        self._engine = engine
        self._thread = ThreadPoolExecutor(1, thread_name_prefix="synclith-listener")
        self._connection: Any = None
        self._raw: Any = None
        self._inbox: Inbox | None = None
        self._bell, self._rope = socket.socketpair()
        self._selector = selectors.DefaultSelector()

    async def _run(self, work: Callable[[], T]) -> T:
        return await asyncio.get_running_loop().run_in_executor(self._thread, work)

    async def open(self, channels: tuple[str, ...]) -> None:
        def connect() -> None:
            self._connection = self._engine.raw_connection()
            self._raw = raw = self._connection.driver_connection
            # It is ours from here on. The pool may open another one in its place.
            self._connection.detach()
            raw.rollback()
            raw.autocommit = True
            self._inbox = Inbox(raw)
            for channel in channels:
                raw.cursor().execute(f"LISTEN {_quote(channel)}")
            self._selector.register(raw, selectors.EVENT_READ)
            self._selector.register(self._bell, selectors.EVENT_READ)

        await self._run(connect)

    async def send(self, channel: str) -> None:
        def execute() -> None:
            with self._engine.begin() as connection:
                connection.execute(select(func.pg_notify(channel, "")))

        await self._run(execute)

    async def hear(self, seconds: float) -> set[str]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + seconds

        def wait() -> set[str]:
            assert self._inbox is not None  # noqa: S101
            heard = self._inbox.take()
            if not heard and self._selector.select(max(0.0, min(SLICE, deadline - loop.time()))):
                heard = self._inbox.take()
            return heard

        while not (heard := await self._run(wait)) and loop.time() < deadline:
            pass
        return heard

    async def close(self) -> None:
        # Ends a wait that nobody waits for any more. The thread closes the connection after
        # whatever it is doing, even if that is still connecting.
        self._rope.send(b"!")

        def close() -> None:
            with contextlib.suppress(Exception):
                if self._raw is not None:
                    # Not close(): SQLAlchemy would try to roll something back first, and complain
                    # loudly if the connection is lost.
                    self._connection.invalidate()
                    self._raw.close()
                elif self._connection is not None:
                    self._connection.close()
            self._selector.close()
            self._bell.close()
            self._rope.close()

        self._thread.submit(close)
        self._thread.shutdown(wait=False)


class AsyncEars:
    """What the two asynchronous drivers have in common."""

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine
        self._connection: AsyncConnection | None = None
        self._raw: Any = None

    async def _connect(self) -> None:
        self._connection = connection = self._engine.connect()
        await connection.start()
        raw = (await connection.get_raw_connection()).driver_connection
        # It is ours from here on. The pool may open another one in its place.
        await connection.run_sync(lambda sync: sync.detach())
        self._raw = raw

    async def send(self, channel: str) -> None:
        async with self._engine.begin() as connection:
            await connection.execute(select(func.pg_notify(channel, "")))

    async def close(self) -> None:
        try:
            if self._connection is not None:
                # SQLAlchemy would try to roll something back first, and complain loudly if the
                # connection is lost.
                if self._raw is not None:
                    await self._connection.invalidate()
                await self._connection.close()
        finally:
            # It lets go of what was detached, but does not close it.
            if self._raw is not None:
                await self._raw.close()


class PsycopgEars(AsyncEars):
    _inbox: Inbox

    async def open(self, channels: tuple[str, ...]) -> None:
        await self._connect()
        await self._raw.rollback()
        await self._raw.set_autocommit(True)
        self._inbox = Inbox(self._raw)
        for channel in channels:
            await self._raw.execute(f"LISTEN {_quote(channel)}")

    async def hear(self, seconds: float) -> set[str]:
        if heard := self._inbox.take():
            return heard
        loop, ready = asyncio.get_running_loop(), asyncio.Event()
        # psycopg does the same while it waits for an answer, so only as long as it does not.
        loop.add_reader(self._raw.fileno(), ready.set)
        try:
            async with asyncio.timeout(seconds):
                await ready.wait()
        except TimeoutError:
            return set()
        finally:
            loop.remove_reader(self._raw.fileno())
        return self._inbox.take()


class AsyncpgEars(AsyncEars):
    def __init__(self, engine: AsyncEngine) -> None:
        super().__init__(engine)
        self._heard: set[str] = set()
        self._news = asyncio.Event()
        self._is_lost = False

    async def open(self, channels: tuple[str, ...]) -> None:
        await self._connect()
        self._raw.add_termination_listener(self._on_end)
        for channel in channels:
            await self._raw.add_listener(channel, self._on_notify)

    def _on_notify(self, _connection: Any, _pid: int, channel: str, _payload: str) -> None:
        self._heard.add(channel)
        self._news.set()

    def _on_end(self, _connection: Any) -> None:
        self._is_lost = True
        self._news.set()

    async def hear(self, seconds: float) -> set[str]:
        with contextlib.suppress(TimeoutError):
            async with asyncio.timeout(seconds):
                await self._news.wait()
        if self._is_lost:
            raise ConnectionError("The connection that listens to PostgreSQL was closed")
        self._news.clear()
        heard, self._heard = self._heard, set()
        return heard
