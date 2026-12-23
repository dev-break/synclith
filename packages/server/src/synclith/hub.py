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
        self._recheck_access = False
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
        self._resolved = self._hub.synclith._resolve(self.principal)
        self._recheck_access = True
        self._wake.set()

    def observe(self, snapshot: Snapshot) -> None:
        """Queue whatever differs from what this client already knows."""
        access_revision = snapshot.revisions.get((access_key(self.identity), ""), 0)
        if self._access_revision is not None and access_revision != self._access_revision:
            self._recheck_access = True
        self._access_revision = access_revision

        for name, version in self._versions(snapshot).items():
            if self._announced.get(name) != version:
                self._outbox[name] = version
        if self._outbox or self._recheck_access:
            self._wake.set()

    def _versions(self, snapshot: Snapshot) -> dict[str, str]:
        return {name: str(item.version(snapshot)) for name, item in self._resolved.items()}

    async def _announce_all(self, kind: str) -> None:
        # Reading happens after the connection was registered with the hub. A commit is
        # either visible to this read or observed by a poll; it cannot fall between. The poll
        # may even be faster than this read, so what it queues meanwhile has to be kept.
        self._outbox.clear()
        snapshot = await self._hub.synclith.store.read(self.partitions())
        access_revision = snapshot.revisions.get((access_key(self.identity), ""), 0)
        if self._access_revision is not None and self._access_revision > access_revision:
            self._recheck_access = True
        else:
            self._access_revision = access_revision
        self._announced = self._versions(snapshot)
        for name, version in self._announced.items():
            if self._outbox.get(name) == version:
                del self._outbox[name]
        if self._outbox or self._recheck_access:
            self._wake.set()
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
        self._authenticated_at = time.monotonic()
        if self._reauthenticate is None:
            return recheck
        principal = await self._reauthenticate()
        if principal is None or self._hub.synclith.identity(principal) != self.identity:
            raise _Revoked
        before = self._resolved
        self.principal = principal
        self._resolved = self._hub.synclith._resolve(principal)
        return recheck or before != self._resolved

    async def run(self) -> None:
        """Send notifications until the client disconnects or loses access."""
        hub = self._hub
        try:
            await self._announce_all("ready")
            while True:
                await _wait(self._wake, hub.heartbeat_interval)
                self._wake.clear()

                expired = time.monotonic() - self._authenticated_at > hub.reauthenticate_interval
                if (self._recheck_access or expired) and await self._refresh_principal():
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
    ) -> None:
        self.synclith = synclith
        self.poll_interval = poll_interval
        self.heartbeat_interval = heartbeat_interval
        self.reauthenticate_interval = reauthenticate_interval
        self.connections: set[Connection[P]] = set()
        self._watcher: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wake = asyncio.Event()
        self._last: Snapshot | None = None

    def registry_changed(self) -> None:
        """A dataset was withdrawn while clients are connected."""
        loop = self._loop
        if loop is not None and not loop.is_closed():
            for connection in list(self.connections):
                loop.call_soon_threadsafe(connection.registry_changed)

    def wake(self) -> None:
        """Poll as soon as possible. Safe to call from any thread, or with no loop at all."""
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._wake.set)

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
            self._last = None
            self._watcher = asyncio.create_task(self._watch(), name="synclith-watcher")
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

    async def _watch(self) -> None:
        while True:
            await _wait(self._wake, self.poll_interval)
            self._wake.clear()
            try:
                await self._poll()
            except Exception:
                # Typically the database being briefly unavailable. Clients keep their
                # data, and the next successful poll catches up.
                self.synclith.metrics.record("poll_failures")
                logger.exception("Synclith could not read the version store")

    async def _poll(self) -> None:
        partitions: set[str] = set()
        for connection in self.connections:
            partitions |= connection.partitions()
        snapshot = await self.synclith.store.read(partitions)
        self.synclith.metrics.record("polls")
        # A client that connected during the read may belong to a partition this snapshot
        # does not contain. Its revisions would look like zero, and the client would be told
        # an older version than the one it has just received.
        connections = list(self.connections)
        behind = {item for item in connections if not item.partitions() <= partitions}
        if snapshot == self._last and not behind:
            return
        # Such a client may still have missed what the others are told now. Forgetting the
        # snapshot makes the next poll, which covers it, compare everything for everybody.
        self._last = None if behind else snapshot
        for connection in connections:
            if connection not in behind:
                connection.observe(snapshot)
