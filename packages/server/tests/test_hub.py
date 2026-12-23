from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import pytest

from synclith import MemoryVersionStore, Synclith

from .conftest import ALICE, BOB, EVE, Inbox, User

MakeInbox = Callable[[], Inbox]


def build(**options: Any) -> Synclith[User]:
    sync: Synclith[User] = Synclith(
        identify=lambda user: f"{user.org}:{user.id}", poll_interval=0.02, **options
    )
    sync.register("countries", lambda: [])
    sync.register("departments", lambda view: [], partition=lambda user: user.org)
    sync.register("payroll", lambda: [], access=lambda user: user.role == "manager")
    return sync


async def test_ready_lists_exactly_the_visible_versions(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        ready = await box.next("ready")
        assert ready["versions"] == await sync.versions(BOB)
        assert set(ready["versions"]) == {"countries", "departments"}


async def test_change_notification_carries_only_metadata(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        sync.bump("countries")
        message = await box.next("changed")
    assert message == {
        "type": "changed",
        "versions": {"countries": (await sync.versions(BOB))["countries"]},
    }


async def test_notifications_do_not_leak_across_partitions_or_permissions(
    inbox: MakeInbox,
) -> None:
    sync = build()
    acme, globex = inbox(), inbox()
    async with sync.connect(BOB, acme.send), sync.connect(EVE, globex.send):
        await acme.next("ready")
        await globex.next("ready")
        sync.bump("departments", partition="acme")
        sync.bump("payroll")
        assert set((await acme.next("changed"))["versions"]) == {"departments"}
        assert await acme.silence() == []
        assert await globex.silence() == []


async def test_burst_of_changes_is_coalesced(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        for _ in range(100):
            sync.bump("countries")
            sync.bump("departments", partition="acme")
        messages = await box.silence()
    assert 1 <= len(messages) <= 3
    assert messages[-1]["versions"]["countries"] == (await sync.versions(BOB))["countries"]


async def test_slow_client_gets_the_latest_version_not_a_backlog(inbox: MakeInbox) -> None:
    sync, received = build(), []
    gate = asyncio.Event()

    async def slow_send(message: dict[str, Any]) -> None:
        received.append(message)
        if message["type"] == "changed":
            await gate.wait()

    async with sync.connect(BOB, slow_send) as connection:
        while not received:  # noqa: ASYNC110
            await asyncio.sleep(0.005)
        for _ in range(20):
            sync.bump("countries")
            await asyncio.sleep(0.03)
        assert len(connection._outbox) == 1
        gate.set()
        await asyncio.sleep(0.05)
    changed = [message for message in received if message["type"] == "changed"]
    assert len(changed) == 2
    assert changed[-1]["versions"] == {"countries": (await sync.versions(BOB))["countries"]}


class PausedPolls:
    """Holds the hub's polls back, before or after they read, while clients read freely."""

    def __init__(self, sync: Synclith[User], *, before_reading: bool) -> None:
        self.waiting = asyncio.Event()
        self.release = asyncio.Event()
        self._read = sync.store.read
        self._before = before_reading
        sync.store.read = self.read  # type: ignore[method-assign]

    async def read(self, partitions: Any) -> Any:
        # Connections read for themselves from a task of their own.
        is_poll = asyncio.current_task().get_name() == "synclith-watcher"  # type: ignore[union-attr]
        if is_poll and self._before:
            self.waiting.set()
            await self.release.wait()
        snapshot = await self._read(partitions)
        if is_poll and not self._before:
            self.waiting.set()
            await self.release.wait()
        return snapshot


async def test_client_connecting_during_a_poll_is_not_told_older_versions(
    inbox: MakeInbox,
) -> None:
    """The poll under way has not read the partition of a client that connects meanwhile."""
    sync = build()
    sync.bump("departments", partition="globex")
    acme, globex = inbox(), inbox()
    async with sync.connect(BOB, acme.send):
        await acme.next("ready")
        polls = PausedPolls(sync, before_reading=False)
        sync.bump("countries")
        await polls.waiting.wait()
        async with sync.connect(EVE, globex.send):
            ready = await globex.next("ready")
            assert ready["versions"] == await sync.versions(EVE)
            polls.release.set()
            assert set((await acme.next("changed"))["versions"]) == {"countries"}
            assert await globex.silence() == []
            # Nothing was mistaken for a change of permissions either.
            assert sync.metrics.snapshot().get("connections_revoked", 0) == 0


async def test_client_connecting_during_a_poll_still_hears_what_that_poll_found(
    inbox: MakeInbox,
) -> None:
    """A change after the client's own read, seen first by a poll that does not cover it."""
    sync = build()
    acme, globex = inbox(), inbox()
    async with sync.connect(BOB, acme.send):
        await acme.next("ready")
        polls = PausedPolls(sync, before_reading=True)
        await polls.waiting.wait()
        async with sync.connect(EVE, globex.send):
            await globex.next("ready")
            sync.bump("countries")
            polls.release.set()
            latest = (await sync.versions(EVE))["countries"]
            assert (await globex.next("changed"))["versions"] == {"countries": latest}
            assert await globex.silence() == []


async def test_change_between_registration_and_first_poll_is_not_lost(inbox: MakeInbox) -> None:
    """Commit at every possible moment around connecting: ready or changed must report it."""
    for delay in range(12):
        sync, box = build(), inbox()

        async def commit_later(ticks: int = delay, target: Synclith[User] = sync) -> None:
            for _ in range(ticks):
                await asyncio.sleep(0)
            target.bump("countries")

        committing = asyncio.create_task(commit_later())
        async with sync.connect(BOB, box.send):
            await committing
            latest = (await sync.versions(BOB))["countries"]
            seen = (await box.next("ready"))["versions"]["countries"]
            if seen != latest:
                seen = (await box.next("changed"))["versions"]["countries"]
        assert seen == latest


async def test_permission_change_sends_a_new_manifest(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    user = {"value": User("carol", role="clerk")}

    async def reauthenticate() -> User:
        return user["value"]

    async with sync.connect(user["value"], box.send, reauthenticate=reauthenticate):
        assert "payroll" not in (await box.next("ready"))["versions"]
        user["value"] = User("carol", role="manager")
        sync.access_changed("acme:carol")
        assert "payroll" in (await box.next("manifest"))["versions"]
        user["value"] = User("carol", role="clerk")
        sync.access_changed("acme:carol")
        assert "payroll" not in (await box.next("manifest"))["versions"]


async def test_access_change_of_someone_else_is_silent(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        sync.access_changed("acme:alice")
        assert await box.silence() == []


@pytest.mark.parametrize("outcome", [None, User("mallory")])
async def test_expired_or_swapped_credentials_end_the_connection(
    inbox: MakeInbox, outcome: User | None
) -> None:
    sync, box = build(), inbox()

    async def reauthenticate() -> User | None:
        return outcome

    async with sync.connect(BOB, box.send, reauthenticate=reauthenticate) as connection:
        await box.next("ready")
        sync.access_changed("acme:bob")
        async with asyncio.timeout(2):
            await connection.closed.wait()
        assert connection.revoked


async def test_credentials_are_rechecked_periodically(inbox: MakeInbox) -> None:
    sync, box = build(heartbeat_interval=0.03, reauthenticate_interval=0.05), inbox()
    calls = 0

    async def reauthenticate() -> User | None:
        nonlocal calls
        calls += 1
        return BOB if calls < 3 else None

    async with sync.connect(BOB, box.send, reauthenticate=reauthenticate) as connection:
        async with asyncio.timeout(2):
            await connection.closed.wait()
    assert calls == 3
    assert connection.revoked


async def test_heartbeat_keeps_idle_connections_alive(inbox: MakeInbox) -> None:
    sync, box = build(heartbeat_interval=0.02), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        assert await box.next() == {"type": "ping"}
        assert await box.next() == {"type": "ping"}


async def test_failing_transport_only_ends_its_own_connection(inbox: MakeInbox) -> None:
    sync, healthy = build(), inbox()

    async def broken_send(message: dict[str, Any]) -> None:
        if message["type"] == "changed":
            raise ConnectionResetError

    async with sync.connect(ALICE, broken_send) as broken, sync.connect(BOB, healthy.send):
        await healthy.next("ready")
        sync.bump("countries")
        await healthy.next("changed")
        async with asyncio.timeout(2):
            await broken.closed.wait()
        assert not broken.revoked
        sync.bump("countries")
        await healthy.next("changed")
    assert sync.metrics.snapshot()["notifications_failed"] == 1


async def test_withdrawn_dataset_disappears_from_connected_clients(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        sync.unregister("countries")
        assert set((await box.next("manifest"))["versions"]) == {"departments"}


async def test_epoch_rotation_is_announced(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        await sync.rotate_epoch()
        assert set((await box.next("changed"))["versions"]) == {"countries", "departments"}


async def test_watcher_survives_store_outages_and_catches_up(inbox: MakeInbox) -> None:
    class FlakyStore(MemoryVersionStore):
        down = False

        async def read(self, partitions: Any) -> Any:
            if self.down:
                raise ConnectionError("database is restarting")
            return await super().read(partitions)

    store = FlakyStore()
    sync, box = build(store=store), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        store.down = True
        sync.bump("countries")
        assert await box.silence(0.1) == []
        store.down = False
        assert set((await box.next("changed"))["versions"]) == {"countries"}
    assert sync.metrics.snapshot()["poll_failures"] >= 1


async def test_nothing_runs_while_nobody_is_connected(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    async with sync.connect(BOB, box.send):
        await box.next("ready")
    assert sync.connections == ()
    polls = sync.metrics.snapshot().get("polls", 0)
    await asyncio.sleep(0.1)
    assert sync.metrics.snapshot().get("polls", 0) == polls
    async with sync.connect(BOB, box.send):
        await box.next("ready")
        sync.bump("countries")
        await box.next("changed")


async def test_disconnecting_never_hangs(inbox: MakeInbox) -> None:
    """Disconnect in every phase of the delivery loop, including while it is being woken up."""
    sync = build()
    async with asyncio.timeout(5):
        for ticks in range(40):
            box = inbox()
            async with sync.connect(BOB, box.send) as connection:
                await box.next("ready")
                for _ in range(ticks % 8):
                    await asyncio.sleep(0)
                sync.bump("countries")
                connection._wake.set()
    assert sync.connections == ()


class SlowReads(MemoryVersionStore):
    """Delays the answer of selected reads after their content has been determined."""

    def __init__(self) -> None:
        super().__init__()
        self.delays: list[float] = []

    async def read(self, partitions: Any) -> Any:
        snapshot = await super().read(partitions)
        if self.delays:
            await asyncio.sleep(self.delays.pop(0))
        return snapshot


async def test_poll_that_overtakes_the_first_read_loses_nothing(inbox: MakeInbox) -> None:
    store = SlowReads()
    sync, first, second = build(store=store), inbox(), inbox()
    async with sync.connect(BOB, first.send):
        await first.next("ready")
        await asyncio.sleep(0.05)
        # The new connection reads the old state, and gets it after the change was polled.
        store.delays = [0.15]
        async with sync.connect(BOB, second.send):
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            sync.bump("countries")
            latest = (await sync.versions(BOB))["countries"]
            seen = (await second.next("ready"))["versions"]["countries"]
            if seen != latest:
                seen = (await second.next("changed"))["versions"]["countries"]
            assert seen == latest


async def test_permissions_changing_twice_during_authentication(inbox: MakeInbox) -> None:
    sync, box = build(), inbox()
    current = {"user": User("carol", role="clerk")}
    entered = asyncio.Event()

    async def slow_reauthentication() -> User:
        user = current["user"]
        entered.set()
        await asyncio.sleep(0.1)
        return user

    async with sync.connect(current["user"], box.send, reauthenticate=slow_reauthentication):
        await box.next("ready")
        current["user"] = User("carol", role="manager")
        sync.access_changed("acme:carol")
        await entered.wait()
        current["user"] = User("carol", role="clerk")
        sync.access_changed("acme:carol")
        assert "payroll" in (await box.next("manifest"))["versions"]
        assert "payroll" not in (await box.next("manifest"))["versions"]
