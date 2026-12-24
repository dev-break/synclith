from __future__ import annotations

import asyncio
import contextvars
import gc
import itertools
import json
import threading
import time
from collections.abc import Callable, Collection, Iterable
from typing import Any

import pytest
from sqlalchemy import Engine, insert, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import Session, sessionmaker

from synclith import MemoryVersionStore, Snapshot, Synclith, SynclithError, View, core
from synclith.audit import has_changed
from synclith.sqlalchemy import SQLAlchemyVersionStore, track

from .conftest import ALICE, BOB, EVE, Base, Country, Inbox, User

MakeInbox = Callable[[], Inbox]


@pytest.fixture(autouse=True)
def without_pause(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(core, "AUDIT_PAUSE", 0.01)


def build(**options: Any) -> Synclith[User]:
    return Synclith(
        identify=lambda user: f"{user.org}:{user.id}", secret="test", poll_interval=0.02, **options
    )


class Table:
    """Data that can be changed without telling anybody."""

    def __init__(self, *rows: Any) -> None:
        self.rows = list(rows)
        self.loads = 0

    def load(self) -> list[Any]:
        self.loads += 1
        return list(self.rows)


def counters(sync: Synclith[User], *names: str) -> list[float]:
    snapshot = sync.metrics.snapshot()
    return [snapshot.get(name, 0) for name in names]


async def until(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not condition():  # noqa: ASYNC110
            await asyncio.sleep(0.01)


async def data(sync: Synclith[User], user: User, name: str) -> Any:
    answer = await sync.fetch(user, name)
    assert answer is not None
    return json.loads(answer[1])


# -- What is found --------------------------------------------------------------------------


async def test_change_that_nobody_reported_is_found(caplog: pytest.LogCaptureFixture) -> None:
    events: list[tuple[str, dict[str, Any]]] = []
    sync = build(on_event=lambda name, details: events.append((name, dict(details))))
    table = Table("KZ")
    sync.register("countries", table.load)
    assert await data(sync, ALICE, "countries") == ["KZ"]
    assert await sync.audit() == []

    table.rows.append("DE")
    assert await sync.audit() == [View("countries")]
    assert ("unreported_changes", {"amount": 1, "dataset": "countries", "partition": None}) in (
        events
    )
    assert counters(sync, "audits", "audits_inconclusive") == [2, 0]
    assert "'countries' has changed, but its version has not" in caplog.text


async def test_change_that_was_reported_is_not_found() -> None:
    sync, table = build(), Table("KZ")
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    table.rows.append("DE")
    sync.bump("countries")
    # The version in memory is outdated, so there is nothing to compare it with.
    assert await sync.audit() == []
    assert table.loads == 1
    assert await data(sync, ALICE, "countries") == ["KZ", "DE"]
    assert await sync.audit() == []


async def test_audit_changes_nothing_by_itself() -> None:
    sync, table = build(), Table("KZ")
    sync.register("countries", table.load)
    version = (await sync.versions(ALICE))["countries"]
    await sync.fetch(ALICE, "countries")
    table.rows.append("DE")
    assert len(await sync.audit()) == 1
    # The same version must never stand for two different contents.
    assert await sync.fetch(BOB, "countries") == (version, b'["KZ"]')
    # Clients still have outdated data, so it is still worth reporting.
    assert len(await sync.audit()) == 1


async def test_repair_creates_a_new_version_once() -> None:
    sync, table = build(), Table("KZ")
    sync.register("countries", table.load)
    known = await sync.versions(ALICE)
    await sync.fetch(ALICE, "countries")
    table.rows.append("DE")
    assert await sync.audit(repair=True) == [View("countries")]
    answer = json.loads(await sync.sync(ALICE, known))
    assert answer["changed"]["countries"]["data"] == ["KZ", "DE"]
    repaired = await sync.versions(ALICE)
    assert await sync.audit(repair=True) == []
    assert await sync.versions(ALICE) == repaired


async def test_every_view_is_audited_and_only_its_partition_repaired() -> None:
    sync = build()
    names = {"acme": ["Finance"], "globex": ["Finance"]}
    sync.register(
        "departments",
        lambda view: [view.scope, *names[view.partition]],
        partition=lambda user: user.org,
        scope=lambda user: user.role,
    )
    for user in (ALICE, BOB, EVE):
        await sync.fetch(user, "departments")
    acme, globex = await sync.versions(ALICE), await sync.versions(EVE)
    names["acme"].append("Legal")
    found = await sync.audit(repair=True)
    assert [(view.partition, view.scope) for view in found] == [
        ("acme", "manager"),
        ("acme", "clerk"),
    ]
    after = (await sync.versions(ALICE))["departments"]
    # One new version, although two views have changed.
    assert after.endswith(".1")
    assert after != acme["departments"]
    assert await sync.versions(EVE) == globex


@pytest.mark.parametrize(
    ("before", "now", "expected"),
    [
        ('[{"active":true}]', '[{"active":1}]', True),
        ('["a,b"]', '["a","b"]', True),
        ('{"rows":[1,2]}', '{"rows":[2,1]}', False),
        ('[{"a":1,"b":[]},{"a":2}]', '[{"a":2},{"b":[],"a":1}]', False),
        # Rows as lists: another order of rows, and two values that were swapped.
        ('[["std",19,7],["low",5,1]]', '[["low",5,1],["std",19,7]]', False),
        ('[["std",19,7],["low",5,1]]', '[["std",7,19],["low",5,1]]', True),
        ('[["KZ",["a","b"]]]', '[["KZ",["b","a"]]]', False),
    ],
)
def test_what_counts_as_a_change(before: str, now: str, expected: bool) -> None:
    assert has_changed(before.encode(), now.encode(), now.encode()) is expected
    assert not has_changed(before.encode(), now.encode(), b'"something else"')


# -- What is not ----------------------------------------------------------------------------


async def test_another_order_is_no_proof_of_a_change(caplog: pytest.LogCaptureFixture) -> None:
    sync, table = build(), Table({"code": "KZ", "tags": [1, 2]}, {"code": "DE", "tags": []})
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    table.rows = [{"tags": [], "code": "DE"}, {"tags": [2, 1], "code": "KZ"}]
    version = await sync.versions(ALICE)
    assert await sync.audit(repair=True) == []
    assert await sync.versions(ALICE) == version
    assert counters(sync, "unreported_changes", "audits_inconclusive") == [0, 1]
    assert "'countries' cannot be audited" in caplog.text


async def test_data_with_the_time_is_not_repaired_forever(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.undo()
    sync = build()
    sync.register("clock", lambda: {"generated": int(time.time())})
    await sync.fetch(ALICE, "clock")
    version = await sync.versions(ALICE)
    await asyncio.sleep(1)
    # Two calls right after each other return the same second.
    assert await sync.audit(repair=True) == []
    assert await sync.versions(ALICE) == version
    assert counters(sync, "unreported_changes", "audits_inconclusive") == [0, 1]


async def test_loader_that_never_returns_the_same_is_not_repaired_forever() -> None:
    sync, numbers = build(), itertools.count()
    sync.register("clock", lambda: {"generated": next(numbers)})
    await sync.fetch(ALICE, "clock")
    version = await sync.versions(ALICE)
    assert await sync.audit(repair=True) == []
    assert await sync.versions(ALICE) == version
    assert counters(sync, "unreported_changes", "audits_inconclusive") == [0, 1]


@pytest.mark.parametrize("call", [2, 3])
async def test_change_reported_during_the_audit_is_no_false_alarm(call: int) -> None:
    sync, table = build(), Table("KZ")

    def load() -> list[Any]:
        rows = table.load()
        if table.loads == call:
            # Data and version are committed right before the loader reads.
            table.rows.append("DE")
            sync.bump("countries")
            return list(table.rows)
        return rows

    sync.register("countries", load)
    await sync.fetch(ALICE, "countries")
    if call == 3:
        table.rows.append("FR")
    assert await sync.audit(repair=True) == []
    assert (await sync.versions(ALICE))["countries"].endswith(".1")
    assert counters(sync, "unreported_changes", "audits_inconclusive") == [0, 0]


async def test_dataset_registered_again_during_the_audit_is_not_blamed() -> None:
    sync, table = build(), Table("KZ")

    def load() -> list[Any]:
        rows = table.load()
        if table.loads == 3:
            sync.unregister("countries")
            sync.register("countries", lambda: ["other"])
        return rows

    sync.register("countries", load)
    await sync.fetch(ALICE, "countries")
    table.rows.append("DE")
    assert await sync.audit(repair=True) == []
    assert (await sync.versions(ALICE))["countries"].endswith(".0")


async def test_dataset_withdrawn_before_its_turn_is_not_loaded() -> None:
    sync, table = build(), Table("KZ")

    def first() -> list[Any]:
        if "second" in sync.datasets and counters(sync, "loads") == [2]:
            sync.unregister("second")
        return []

    sync.register("first", first)
    sync.register("second", table.load)
    await sync.fetch(ALICE, "first")
    await sync.fetch(ALICE, "second")
    assert await sync.audit() == []
    assert table.loads == 1


@pytest.mark.parametrize("failure", [RuntimeError, asyncio.CancelledError])
async def test_failing_loader_does_not_stop_the_audit_of_others(
    failure: type[BaseException],
) -> None:
    sync, table = build(), Table("KZ")
    broken = False

    async def flaky() -> list[Any]:
        if broken:
            raise failure
        return []

    sync.register("flaky", flaky)
    sync.register("countries", table.load)
    await sync.sync(ALICE, {"flaky": None, "countries": None})
    broken = True
    table.rows.append("DE")
    assert await sync.audit() == [View("countries")]
    assert counters(sync, "load_failures", "audits") == [1, 1]
    # It is still delivered from memory.
    assert await data(sync, ALICE, "flaky") == []


async def test_loaders_that_hang_cost_two_calls_and_no_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(core, "AUDIT_LOAD_TIMEOUT", 0.03)
    sync, gate, calls = build(max_concurrent_loads=2), asyncio.Event(), 0
    hangs = False

    async def upstream() -> list[Any]:
        nonlocal calls
        if hangs:
            calls += 1
            await gate.wait()
        return []

    # As many as there are slots, and more, all from a source that no longer answers.
    for name in "abcd":
        sync.register(name, upstream)
        await sync.fetch(ALICE, name)
    hangs = True
    audits = await asyncio.gather(*(sync.audit() for _ in range(6)), return_exceptions=True)
    # An empty list would say that everything is in order.
    assert {str(error) for error in audits} == {
        "Not everything could be audited, because loaders have not returned: a, b"
    }
    assert calls == 2
    assert counters(sync, "load_failures") == [2]

    # Both slots are free.
    both = asyncio.Barrier(2)

    async def healthy() -> list[str]:
        await both.wait()
        return ["KZ"]

    for name in ("countries", "currencies"):
        sync.register(name, healthy)
    async with asyncio.timeout(3):
        await asyncio.gather(sync.fetch(ALICE, "countries"), sync.fetch(ALICE, "currencies"))
    for name in ("countries", "currencies"):
        sync.unregister(name)

    hangs = False
    gate.set()
    await asyncio.sleep(0.01)
    monkeypatch.undo()
    assert await sync.audit() == []
    assert counters(sync, "audits") == [4]


async def test_audits_at_the_same_moment_repair_something_once() -> None:
    sync, table = build(), Table("KZ")
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    table.rows.append("DE")
    first, second = await asyncio.gather(sync.audit(repair=True), sync.audit(repair=True))
    assert (first, second) == ([View("countries")], [])
    assert (await sync.versions(ALICE))["countries"].endswith(".1")


@pytest.mark.parametrize("position", [0, 1, 2])
async def test_slow_loader_does_not_hide_changes_of_others(
    position: int, inbox: MakeInbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(core, "AUDIT_LOAD_TIMEOUT", 0.2)
    sync, first, second = build(audit_interval=0.05, audit_repair=True), Table(), Table()

    async def slow() -> list[Any]:
        # It always returns, but never in time.
        if counters(sync, "loads")[0] >= 3:
            await asyncio.sleep(0.3)
        return []

    datasets: list[tuple[str, Callable[[], Any]]] = [("first", first.load), ("second", second.load)]
    datasets.insert(position, ("slow", slow))
    for name, load in datasets:
        sync.register(name, load)
        await sync.fetch(ALICE, name)
    first.rows.append("unreported")
    second.rows.append("unreported")
    assert {view.dataset for view in await sync.audit()} == {"first", "second"}
    async with sync.connect(ALICE, inbox().send):
        await until(lambda: counters(sync, "unreported_changes")[0] >= 4)
    versions = await sync.versions(ALICE)
    assert [versions[name][-2:] for name in ("first", "second", "slow")] == [".1", ".1", ".0"]


async def test_audit_that_ends_early_says_so_and_continues_where_it_was(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(core, "AUDIT_LOAD_TIMEOUT", 0.05)
    sync, before, after = build(), Table(), Table()
    gate = asyncio.Event()
    gate.set()

    async def hanging() -> list[Any]:
        await gate.wait()
        return []

    sync.register("before", before.load)
    sync.register("hanging", hanging)
    sync.register("hanging-too", hanging)
    sync.register("after", after.load)
    for name in sync.datasets:
        await sync.fetch(ALICE, name)
    before.rows.append("unreported")
    after.rows.append("unreported")

    gate.clear()
    with pytest.raises(SynclithError, match="Not everything could be audited"):
        await sync.audit(repair=True)
    assert after.loads == 1
    # What was found until then is not lost.
    assert counters(sync, "unreported_changes") == [1]
    versions = await sync.versions(ALICE)
    assert (versions["before"][-2:], versions["after"][-2:]) == (".1", ".0")

    gate.set()
    await until(lambda: not sync._stuck)
    gate.clear()
    # Now it is the first one. That the last two hang again does not matter to it.
    assert await sync.audit(repair=True) == [View("after")]
    gate.set()


@pytest.mark.parametrize("slow_first", [True, False])
async def test_slow_partition_does_not_hide_changes_of_others(
    slow_first: bool, inbox: MakeInbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(core, "AUDIT_LOAD_TIMEOUT", 0.2)
    sync, table = build(audit_interval=0.05, audit_repair=True), Table()

    async def load(view: View) -> list[Any]:
        if view.partition == "globex":
            return table.load()
        if counters(sync, "loads")[0] >= 2:
            await asyncio.sleep(0.3)
        return []

    sync.register("departments", load, partition=lambda user: user.org)
    for user in (ALICE, EVE) if slow_first else (EVE, ALICE):
        await sync.fetch(user, "departments")
    table.rows.append("unreported")
    for _ in range(2):
        assert [view.partition for view in await sync.audit()] == ["globex"]
    # One line and one count for each audit that has to do without the slow one.
    assert counters(sync, "load_failures")[0] >= 2
    async with sync.connect(ALICE, inbox().send):
        await until(lambda: counters(sync, "unreported_changes")[0] >= 3)
    assert (await sync.versions(EVE))["departments"].endswith(".1")
    assert (await sync.versions(ALICE))["departments"].endswith(".0")


async def test_callers_that_give_up_do_not_leave_a_thread_each() -> None:
    sync, gate, table = build(), threading.Event(), Table()

    def hanging() -> list[Any]:
        rows = table.load()
        if table.loads > 1:
            gate.wait(10)
        return rows

    sync.register("hanging", hanging)
    await sync.fetch(ALICE, "hanging")
    try:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(sync.audit(), 0.05)
        for _ in range(4):
            assert await asyncio.wait_for(sync.audit(), 3) == []
        assert table.loads == 2
    finally:
        gate.set()
    await until(lambda: not sync._stuck)
    assert await sync.audit() == []
    assert table.loads == 3


async def test_failure_after_everybody_has_given_up_is_retrieved(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(core, "AUDIT_LOAD_TIMEOUT", 0.02)
    sync = build()

    async def failing() -> list[Any]:
        if counters(sync, "loads")[0]:
            await asyncio.sleep(0.05)
            raise RuntimeError("too late")
        return []

    sync.register("failing", failing)
    await sync.fetch(ALICE, "failing")
    assert await sync.audit() == []
    await until(lambda: not sync._stuck)
    await asyncio.sleep(0)
    gc.collect()
    assert "never retrieved" not in caplog.text


async def test_loader_may_change_what_it_gets() -> None:
    sync = build()

    def load(view: View) -> dict[str, Any]:
        view.scope["seen"] = view.scope.get("seen", 0) + 1
        return dict(view.scope)

    sync.register("limits", load, scope=lambda user: {"role": user.role})
    assert await data(sync, ALICE, "limits") == {"role": "manager", "seen": 1}
    assert await sync.audit() == []
    assert counters(sync, "audits", "audits_inconclusive") == [1, 0]


async def test_audit_does_not_count_as_use_of_the_cache() -> None:
    sync = build(payload_cache_size=2)
    for name in "abc":
        sync.register(name, lambda: [])
    await sync.fetch(ALICE, "a")
    await sync.fetch(ALICE, "b")
    await sync.audit()
    assert counters(sync, "payload_cache_hits") == [0]
    await sync.fetch(ALICE, "c")
    assert [key[0] for key in sync._payloads] == ["b", "c"]


async def test_audit_needs_the_payload_cache() -> None:
    with pytest.raises(ValueError, match="payload_cache_size"):
        build(payload_cache_size=0, audit_interval=60)
    with pytest.raises(ValueError, match="payload_cache_size"):
        await build(payload_cache_size=0).audit()


async def test_repair_needs_a_store_that_can_do_it() -> None:
    class Minimal:
        """What the protocol asks for, and nothing else."""

        def __init__(self) -> None:
            self.memory = MemoryVersionStore()

        async def read(self, partitions: Collection[str]) -> Snapshot:
            return await self.memory.read(partitions)

        def read_locked(
            self, partitions: Collection[str], datasets: Collection[str], tx: Any
        ) -> Snapshot:
            return self.memory.read_locked(partitions, datasets, tx)

        def bump(self, keys: Iterable[tuple[str, str]], tx: Any) -> None:
            self.memory.bump(keys, tx)

        async def rotate_epoch(self) -> str:
            return await self.memory.rotate_epoch()

    with pytest.raises(TypeError, match="bump_alone"):
        build(store=Minimal(), audit_interval=60, audit_repair=True)
    sync = build(store=Minimal(), audit_interval=60)
    assert await sync.audit() == []
    with pytest.raises(TypeError, match="bump_alone"):
        await sync.audit(repair=True)


# -- Regular audits ---------------------------------------------------------------------------


async def test_connected_clients_hear_of_a_change_that_was_repaired(inbox: MakeInbox) -> None:
    sync, table, box = build(audit_interval=0.05, audit_repair=True), Table("KZ"), inbox()
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        table.rows.append("DE")
        message = await box.next("changed")
        assert message["versions"] == await sync.versions(ALICE)
        assert await box.silence() == []
    assert await data(sync, ALICE, "countries") == ["KZ", "DE"]


async def test_regular_audits_only_report_unless_told_otherwise(inbox: MakeInbox) -> None:
    sync, table, box = build(audit_interval=0.03), Table("KZ"), inbox()
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        table.rows.append("DE")
        await until(lambda: counters(sync, "unreported_changes")[0] >= 2)
        assert await box.silence() == []


async def test_nothing_is_audited_by_default_or_while_nobody_is_connected(
    inbox: MakeInbox,
) -> None:
    quiet, sync, box = build(), build(audit_interval=0.02), inbox()
    for one in (quiet, sync):
        one.register("countries", lambda: [])
        await one.fetch(ALICE, "countries")
    async with quiet.connect(ALICE, box.send):
        await asyncio.sleep(0.1)
    assert counters(quiet, "audits") == [0]
    assert counters(sync, "audits") == [0]
    async with sync.connect(ALICE, box.send):
        await until(lambda: counters(sync, "audits")[0] >= 1)
    await asyncio.sleep(0.05)
    done = counters(sync, "audits")
    await asyncio.sleep(0.1)
    assert counters(sync, "audits") == done
    assert "synclith-auditor" not in {task.get_name() for task in asyncio.all_tasks()}
    # And again for the next one.
    async with sync.connect(ALICE, box.send):
        await until(lambda: counters(sync, "audits")[0] > done[0])


async def test_everything_in_memory_has_its_own_time(inbox: MakeInbox) -> None:
    sync, early, late, box = build(audit_interval=0.4), Table(), Table(), inbox()
    sync.register("early", early.load)
    sync.register("late", late.load)
    await sync.fetch(ALICE, "early")
    async with sync.connect(ALICE, box.send):
        await asyncio.sleep(0.2)
        await sync.fetch(ALICE, "late")
        await until(lambda: early.loads == 2)
        assert late.loads == 1
        await until(lambda: late.loads == 2)


async def test_auditor_sleeps_until_there_is_something_to_do(
    inbox: MakeInbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    sync, looks = build(audit_interval=30), 0
    sync.register("countries", lambda: [])
    await sync.fetch(ALICE, "countries")
    audit_due = sync._audit_due

    async def look(*args: Any) -> float:
        nonlocal looks
        looks += 1
        return await audit_due(*args)

    def auditors() -> int:
        return [task.get_name() for task in asyncio.all_tasks()].count("synclith-auditor")

    monkeypatch.setattr(sync, "_audit_due", look)
    async with sync.connect(ALICE, inbox().send), sync.connect(BOB, inbox().send):
        async with sync.connect(EVE, inbox().send):
            await asyncio.sleep(0.1)
            assert auditors() == 1
        await asyncio.sleep(0.05)
        assert looks == 1
    # It does not sleep on when everybody has left.
    await until(lambda: auditors() == 0)
    async with sync.connect(ALICE, inbox().send):
        await until(lambda: looks == 2)


async def test_repair_is_announced_at_once(inbox: MakeInbox) -> None:
    table, box = Table("KZ"), inbox()
    sync: Synclith[User] = Synclith(identify=lambda user: user.id, poll_interval=60)
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        # Until then, the first poll has not been compared with anything.
        sync.nudge()
        await until(lambda: counters(sync, "polls") == [1])
        table.rows.append("DE")
        await sync.audit(repair=True)
        await box.next("changed")


async def test_repair_that_hangs_is_given_up(
    inbox: MakeInbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(core, "READ_TIMEOUT", 0.05)

    class Stuck(MemoryVersionStore):
        hangs = True

        async def bump_alone(self, keys: Iterable[tuple[str, str]]) -> None:
            if self.hangs:
                await asyncio.sleep(60)
            await super().bump_alone(keys)

    store, table, box = Stuck(), Table("KZ"), inbox()
    sync = build(store=store, audit_interval=0.03, audit_repair=True)
    sync.register("countries", table.load)
    await sync.fetch(ALICE, "countries")
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        table.rows.append("DE")
        await until(lambda: counters(sync, "audit_failures")[0] >= 1)
        store.hangs = False
        await box.next("changed")


async def test_short_visits_are_enough_to_find_and_repair_something(inbox: MakeInbox) -> None:
    sync, box = build(audit_interval=0.1, audit_repair=True), inbox()
    tables = {name: Table(name) for name in "abcde"}

    def slow(table: Table) -> Callable[[], list[Any]]:
        def load() -> list[Any]:
            time.sleep(0.04)
            return table.load()

        return load

    for name, table in tables.items():
        sync.register(name, slow(table))
        await sync.fetch(ALICE, name)
    before = await sync.versions(ALICE)
    for table in tables.values():
        table.rows.append("unreported")
    async with asyncio.timeout(5):
        # Nobody stays long enough for all five.
        while before.items() & (await sync.versions(ALICE)).items():
            async with sync.connect(ALICE, box.send):
                await asyncio.sleep(0.06)


async def test_nothing_new_begins_when_everybody_has_left(inbox: MakeInbox) -> None:
    sync, box = build(audit_interval=0.05), inbox()
    tables = [Table() for _ in range(10)]
    began = asyncio.Event()

    def slowly(table: Table) -> Callable[[], Any]:
        async def load() -> list[Any]:
            rows = table.load()
            if table.loads == 2:
                began.set()
                await asyncio.sleep(0.05)
            return rows

        return load

    for index, table in enumerate(tables):
        sync.register(str(index), slowly(table))
        await sync.fetch(ALICE, str(index))
    async with sync.connect(ALICE, box.send):
        async with asyncio.timeout(3):
            await began.wait()
    await asyncio.sleep(0.2)
    assert sum(table.loads for table in tables) == 11


async def test_loaders_do_not_run_as_whoever_connected_first(inbox: MakeInbox) -> None:
    tenant: contextvars.ContextVar[str | None] = contextvars.ContextVar("tenant", default=None)
    settings: contextvars.ContextVar[str] = contextvars.ContextVar("settings")
    # What an application sets once, before it creates the server, is there for everybody.
    settings.set("for all")
    sync, box = build(audit_interval=0.03), inbox()
    seen: list[tuple[str, str | None]] = []

    def load(view: View) -> list[str]:
        seen.append((settings.get(), tenant.get()))
        return [str(view.partition)]

    sync.register("departments", load, partition=lambda user: user.org)
    await sync.fetch(EVE, "departments")
    tenant.set("acme")
    async with sync.connect(ALICE, box.send):
        await until(lambda: len(seen) >= 3)
    assert set(seen) == {("for all", None)}


@pytest.mark.parametrize("hangs", [False, True])
async def test_failing_audit_is_counted_and_repeated(
    hangs: bool, inbox: MakeInbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(core, "READ_TIMEOUT", 0.05)

    class Unreliable(MemoryVersionStore):
        is_down = False

        async def read(self, partitions: Collection[str]) -> Snapshot:
            if self.is_down and hangs:
                await asyncio.sleep(60)
            if self.is_down:
                raise ConnectionError("the database is gone")
            return await super().read(partitions)

    store = Unreliable()
    sync, box = build(store=store, audit_interval=0.03), inbox()
    sync.register("countries", lambda: [])
    await sync.fetch(ALICE, "countries")
    async with sync.connect(ALICE, box.send):
        await box.next("ready")
        store.is_down = True
        await until(lambda: counters(sync, "audit_failures")[0] >= 2)
        # At its own pace, and not as fast as it can.
        before = counters(sync, "audit_failures")[0]
        await asyncio.sleep(0.1)
        assert counters(sync, "audit_failures")[0] - before <= 4
        store.is_down = False
        done = counters(sync, "audits")[0]
        await until(lambda: counters(sync, "audits")[0] > done)


def test_auditor_starts_again_in_another_event_loop() -> None:
    sync = build(audit_interval=0.02)
    sync.register("countries", lambda: [])

    async def visit() -> None:
        await sync.fetch(ALICE, "countries")
        done = counters(sync, "audits")[0]
        async with sync.connect(ALICE, Inbox().send):
            await until(lambda: counters(sync, "audits")[0] > done)

    asyncio.run(visit())
    asyncio.run(visit())


# -- With a database ----------------------------------------------------------------------------


def on_database(store: SQLAlchemyVersionStore, sessions: sessionmaker[Session]) -> Synclith[User]:
    sync = build(store=store)

    @sync.dataset("countries")
    def countries() -> list[str]:
        with sessions() as session:
            return list(session.scalars(select(Country.name).order_by(Country.code)))

    return sync


async def test_statement_that_track_does_not_see(
    engine: Engine, sessions: sessionmaker[Session]
) -> None:
    store = SQLAlchemyVersionStore(engine)
    store.create_tables()
    sync = on_database(store, sessions)
    track(sync, sessions, {Country: "countries"})
    with sessions.begin() as session:
        session.add(Country(code="KZ", name="Kazakhstan"))
    assert await data(sync, ALICE, "countries") == ["Kazakhstan"]
    with sessions.begin() as session:
        session.execute(update(Country).values(name="Qazaqstan"))
    assert await data(sync, ALICE, "countries") == ["Qazaqstan"]
    assert await sync.audit() == []

    with sessions.begin() as session:
        session.execute(text("UPDATE countries SET name = upper(name)"))
    known = await sync.versions(ALICE)
    assert await sync.audit(repair=True) == [View("countries")]
    assert await sync.versions(ALICE) != known
    assert await data(sync, ALICE, "countries") == ["QAZAQSTAN"]
    assert await sync.audit() == []


async def test_repair_with_an_async_engine(tmp_path: Any) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'async.db'}")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    store = SQLAlchemyVersionStore(engine)
    await store.create_tables_async()
    sessions = async_sessionmaker(engine)
    sync = build(store=store)

    @sync.dataset("countries")
    async def countries() -> list[str]:
        async with sessions() as session:
            return list(await session.scalars(select(Country.name)))

    assert await data(sync, ALICE, "countries") == []
    async with engine.begin() as connection:
        await connection.execute(insert(Country).values(code="KZ", name="Kazakhstan"))
    assert await sync.audit(repair=True) == [View("countries")]
    assert await data(sync, ALICE, "countries") == ["Kazakhstan"]
    await engine.dispose()
