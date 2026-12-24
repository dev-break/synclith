"""Notification delivery.

Notifications are never produced by application code. The hub watches the version store
and tells each connection which versions are different from the ones it was told before.
Two properties follow:

* Only committed state is visible to the hub, so a rolled back or still open transaction
  cannot cause a notification.
* Every process looks at the same store, so a change committed anywhere reaches the
  clients of every process without a message broker.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import itertools
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import TYPE_CHECKING, Any, Generic, TypeVar

from .metrics import logger
from .store import ALL_PARTITIONS, Snapshot, access_key, partition_key

if TYPE_CHECKING:
    from .core import Synclith

P = TypeVar("P")

Send = Callable[[dict[str, Any]], Awaitable[None]]
Reauthenticate = Callable[[], Awaitable[P | None]]

SEND_TIMEOUT = 10.0
#: Seconds until the next attempt to hear of changes in other processes.
FIRST_RETRY = 1.0
LAST_RETRY = 60.0
#: A database connection that is silently gone would otherwise stop all notifications.
READ_TIMEOUT = 10.0


class _Revoked(Exception):
    """The credentials of a connection are no longer valid."""


async def _wait(event: asyncio.Event, seconds: float) -> None:
    """Wait for an event, but no longer than ``seconds``.

    Not ``asyncio.wait_for()``: on Python 3.11 it swallows a cancellation that coincides
    with the event, and the task that was supposed to end would run forever.
    """
    with contextlib.suppress(TimeoutError):
        async with asyncio.timeout(seconds):
            await event.wait()


class Connection(Generic[P]):
    """One attached client.

    The outbox holds at most one version per dataset. A client that reads slowly receives
    fewer, more recent messages instead of an ever-growing backlog.
    """

    def __init__(
        self,
        hub: Hub[P],
        principal: P,
        send: Send,
        reauthenticate: Reauthenticate[P] | None,
    ) -> None:
        self._hub = hub
        self._transport = send
        self._reauthenticate = reauthenticate
        self._wake = asyncio.Event()
        self._outbox: dict[str, str] = {}
        self._announced: dict[str, str] = {}
        self._access_revision: int | None = None
        # Permissions or datasets have changed. The client gets a new list, whatever comes out.
        self._recheck_access = False
        # They may have changed. The client gets a new list only if it is another one.
        self._verify_access = False
        # When this connection has read the versions, in ticks of the hub, or None while it
        # reads. Only a poll that began later can know more.
        self._read_at: int | None = None
        # No poll has been compared with what this connection has read itself.
        self.is_unchecked = True
        self._missed_news = False
        self._authenticated_at = time.monotonic()
        self._resolved = hub.synclith._resolve(principal)
        self.principal = principal
        self.identity = hub.synclith.identity(principal)
        self.revoked = False
        self.closed = asyncio.Event()

    def partitions(self) -> set[str]:
        keys = {ALL_PARTITIONS, access_key(self.identity)}
        keys.update(partition_key(item.view.partition) for item in self._resolved.values())
        return keys

    def registry_changed(self) -> None:
        # What the datasets are now is looked up together with the principal. A read may be
        # under way that does not cover the partitions of a new one.
        self._recheck_access = True
        self._wake.set()

    @property
    def is_reading(self) -> bool:
        return self._read_at is None

    def is_covered_by(self, partitions: set[str], started_at: int) -> bool:
        """Whether a poll of these partitions that began at ``started_at`` can tell anything.

        If the client has read the versions later, or belongs to a partition that is missing
        there, it would be told an older version than the one it has.
        """
        return (
            self._read_at is not None
            and self._read_at < started_at
            and self.partitions() <= partitions
        )

    def ask_again_when_done(self) -> None:
        self._missed_news = True

    def observe(self, snapshot: Snapshot) -> None:
        """Queue whatever differs from what this client already knows."""
        self.is_unchecked = False
        access_revision = snapshot.revisions.get((access_key(self.identity), ""), 0)
        if self._access_revision is not None and access_revision != self._access_revision:
            self._recheck_access = True
        self._access_revision = access_revision

        for name, version in self._versions(snapshot).items():
            if self._announced.get(name) != version:
                self._outbox[name] = version
            else:
                # What is still waiting for a slow client may be outdated by now.
                self._outbox.pop(name, None)
        self._wake_if_needed()

    def _versions(self, snapshot: Snapshot) -> dict[str, str]:
        return {name: str(item.version(snapshot)) for name, item in self._resolved.items()}

    def _wake_if_needed(self) -> None:
        if self._outbox or self._recheck_access or self._verify_access:
            self._wake.set()

    async def _announce_all(self, kind: str) -> None:
        # Reading happens after the connection was registered with the hub. A commit is
        # either visible to this read or found by a poll that begins later; it cannot fall
        # between.
        self._outbox.clear()
        self._read_at = None
        self.is_unchecked = True
        snapshot = await self._hub.read(self.partitions())
        self._read_at = self._hub.tick()
        if self._missed_news:
            self._missed_news = False
            self._hub.look_again()
        access_revision = snapshot.revisions.get((access_key(self.identity), ""), 0)
        if self._access_revision is not None and self._access_revision != access_revision:
            # Changed again after the principal was looked up, which may therefore be outdated.
            self._recheck_access = True
        if kind == "ready" and access_revision > 0:
            # For the same reason, but the time of the first look is not known. If the
            # permissions of this identity have never changed, they have not since then either.
            self._verify_access = True
        self._access_revision = access_revision
        self._announced = self._versions(snapshot)
        self._wake_if_needed()
        await self.send(
            {
                "type": kind,
                "protocol": 1,
                "heartbeat": self._hub.heartbeat_interval,
                "versions": dict(self._announced),
            }
        )

    async def send(self, message: dict[str, Any]) -> None:
        """Send a raw message. Notifications are sent automatically; this is for diagnostics."""
        async with asyncio.timeout(SEND_TIMEOUT):
            await self._transport(message)

    async def _refresh_principal(self) -> bool:
        """Re-run authentication. Returns whether anything the client sees changed."""
        # Reset first: permissions may change once more while authentication is running.
        recheck, self._recheck_access = self._recheck_access, False
        self._verify_access = False
        self._authenticated_at = time.monotonic()
        if self._reauthenticate is not None:
            principal = await self._reauthenticate()
            if principal is None or self._hub.synclith.identity(principal) != self.identity:
                raise _Revoked
            self.principal = principal
        before = self._resolved
        self._resolved = self._hub.synclith._resolve(self.principal)
        return recheck or before != self._resolved

    async def run(self) -> None:
        """Send notifications until the client disconnects or loses access."""
        hub = self._hub
        try:
            await self._announce_all("ready")
            while True:
                due = self._authenticated_at + hub.reauthenticate_interval
                patience = hub.heartbeat_interval
                # 0 means at every opportunity, not all the time.
                if hub.reauthenticate_interval > 0:
                    patience = max(0.0, min(patience, due - time.monotonic()))
                await _wait(self._wake, patience)
                self._wake.clear()

                look_again = self._recheck_access or self._verify_access or time.monotonic() >= due
                if look_again and await self._refresh_principal():
                    await self._announce_all("manifest")
                    continue

                if self._outbox:
                    versions, self._outbox = self._outbox, {}
                    self._announced.update(versions)
                    await self.send({"type": "changed", "versions": versions})
                    hub.synclith.metrics.record("notifications_sent", datasets=len(versions))
                else:
                    await self.send({"type": "ping"})
        except asyncio.CancelledError:
            raise
        except _Revoked:
            self.revoked = True
            hub.synclith.metrics.record("connections_revoked")
        except Exception as error:
            # The transport is gone or too slow. The client reconnects and compares
            # versions, so nothing has to be retried or stored here.
            hub.synclith.metrics.record("notifications_failed")
            logger.debug("Synclith connection ended: %r", error)
        finally:
            self.closed.set()


class Hub(Generic[P]):
    def __init__(
        self,
        synclith: Synclith[P],
        *,
        poll_interval: float,
        heartbeat_interval: float,
        reauthenticate_interval: float,
        audit_interval: float,
        audit_repair: bool,
    ) -> None:
        self.synclith = synclith
        self.poll_interval = poll_interval
        self.heartbeat_interval = heartbeat_interval
        self.reauthenticate_interval = reauthenticate_interval
        self.audit_interval = audit_interval
        self.audit_repair = audit_repair
        self.connections: set[Connection[P]] = set()
        self._watcher: asyncio.Task[None] | None = None
        self._listener: asyncio.Task[None] | None = None
        self._auditor: asyncio.Task[None] | None = None
        # What the application has set up for everybody, and nothing of any request.
        self._context = contextvars.copy_context()
        self._everybody_left = asyncio.Event()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wake = asyncio.Event()
        # Somebody knows that there is news. The hub also wakes itself up, without knowing any.
        self._has_news = False
        self._last: tuple[Snapshot, set[str]] | None = None
        # Orders what happens in this process. Clocks can stand still.
        self._ticks = itertools.count(1)

    def registry_changed(self) -> None:
        """The set of datasets has changed while clients are connected."""
        loop = self._loop
        if loop is not None and not loop.is_closed():
            for connection in list(self.connections):
                loop.call_soon_threadsafe(connection.registry_changed)

    def wake(self) -> None:
        """Poll as soon as possible. Safe to call from any thread, or with no loop at all."""
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._on_news)

    def _on_news(self) -> None:
        self._has_news = True
        self._wake.set()

    def look_again(self) -> None:
        self._wake.set()

    def tick(self) -> int:
        return next(self._ticks)

    async def read(self, partitions: set[str]) -> Snapshot:
        async with asyncio.timeout(READ_TIMEOUT):
            return await self.synclith.store.read(partitions)

    @contextlib.asynccontextmanager
    async def connect(
        self, principal: P, send: Send, reauthenticate: Reauthenticate[P] | None
    ) -> AsyncIterator[Connection[P]]:
        connection = Connection(self, principal, send, reauthenticate)
        self.connections.add(connection)
        self.synclith.metrics.record("connections_opened")
        # The watcher exists only while somebody is connected, so the application does not
        # have to wire anything into its startup or shutdown.
        if self._watcher is None or self._watcher.done():
            self._loop = asyncio.get_running_loop()
            self._wake = asyncio.Event()
            self._has_news = False
            self._last = None
            self._watcher = asyncio.create_task(self._watch(), name="synclith-watcher")
            self._start_listener()
        self._start_auditor()
        writer = asyncio.create_task(connection.run(), name="synclith-connection")
        try:
            yield connection
        finally:
            self.connections.discard(connection)
            writer.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await writer
            self.synclith.metrics.record("connections_closed")
            if not self.connections and self._watcher is not None:
                self._watcher.cancel()
                self._watcher = None
                if self._listener is not None:
                    self._listener.cancel()
                    self._listener = None
                self._everybody_left.set()

    async def _watch(self) -> None:
        patience = self.poll_interval
        while True:
            await _wait(self._wake, patience)
            self._wake.clear()
            has_news, self._has_news = self._has_news, False
            patience = self.poll_interval
            try:
                await self._poll(has_news)
            except Exception:
                # What somebody has reported does not have to wait for a rare poll.
                self._has_news = self._has_news or has_news
                patience = min(patience, FIRST_RETRY)
                # Typically the database being briefly unavailable. Clients keep their
                # data, and the next successful poll catches up.
                self.synclith.metrics.record("poll_failures")
                logger.exception("Synclith could not read the version store")

    def _start_listener(self) -> None:
        listen = getattr(self.synclith.store, "listen", None)
        if listen is not None:
            self._listener = asyncio.create_task(
                self._listen(listen), name="synclith-listener", context=self._context.copy()
            )

    async def _listen(self, listen: Callable[[Callable[[], None]], Awaitable[None]]) -> None:
        """Look at the store as soon as another process says that it has changed something.

        Polling goes on. It finds what was committed while nobody could be heard.
        """
        delay = FIRST_RETRY
        while True:
            began_at = time.monotonic()
            try:
                await listen(self._on_signal)
                raise ConnectionError("The version store has stopped listening")
            except Exception as error:
                self.synclith.metrics.record("listen_failures")
                logger.warning(
                    "Synclith does not hear of changes in other processes at once, only with "
                    "the next poll: %s",
                    error,
                )
            if time.monotonic() - began_at > LAST_RETRY:
                delay = FIRST_RETRY
            await asyncio.sleep(delay)
            delay = min(2 * delay, LAST_RETRY)

    def _on_signal(self) -> None:
        self.synclith.metrics.record("signals")
        self.wake()

    def _start_auditor(self) -> None:
        if self.audit_interval <= 0:
            return
        loop = asyncio.get_running_loop()
        auditor = self._auditor
        if auditor is not None and not auditor.done() and auditor.get_loop() is loop:
            # It is still busy with what it began for others, or has slept all the time.
            self._everybody_left.clear()
            return
        self._everybody_left = asyncio.Event()
        # Not in the context of whoever happens to connect first. Loaders would otherwise run
        # with the tenant, the trace or the session that an application keeps there.
        self._auditor = loop.create_task(
            self._audit(), name="synclith-auditor", context=self._context.copy()
        )

    async def _audit(self) -> None:
        """Audit while somebody is connected.

        It is never cancelled halfway, since what it has found would be lost. When nobody is
        left, it begins nothing new.
        """
        while self.connections:
            delay = self.audit_interval
            try:
                delay = await self.synclith._audit_due(
                    self.audit_interval, self.audit_repair, lambda: bool(self.connections)
                )
            except Exception:
                self.synclith.metrics.record("audit_failures")
                logger.exception("Synclith could not audit its datasets")
            await _wait(self._everybody_left, delay)

    async def _poll(self, has_news: bool) -> None:
        started_at = self.tick()
        partitions: set[str] = set()
        for connection in self.connections:
            partitions |= connection.partitions()
        snapshot = await self.read(partitions)
        self.synclith.metrics.record("polls")
        last, self._last = self._last, (snapshot, partitions)
        has_changed = last is None or snapshot != last[0]
        # Not only because somebody new is here, whose partition nobody has asked for before.
        # And not only because of that: a partition may have changed just before somebody asked for
        # it the first time.
        is_news = has_news or last is None or _differs(snapshot, *last)
        for connection in list(self.connections):
            if connection.is_covered_by(partitions, started_at):
                if has_changed or connection.is_unchecked:
                    connection.observe(snapshot)
            elif is_news:
                # It knows more than this poll in one respect, and may know less in another.
                # Without news, the next regular poll is soon enough to find out.
                if connection.is_reading:
                    connection.ask_again_when_done()
                else:
                    self._wake.set()


def _differs(snapshot: Snapshot, earlier: Snapshot, partitions: set[str]) -> bool:
    """Whether anything has changed in these partitions since an earlier snapshot."""
    return snapshot.epoch != earlier.epoch or any(
        key[0] in partitions and earlier.revisions.get(key, 0) != revision
        for key, revision in snapshot.revisions.items()
    )
