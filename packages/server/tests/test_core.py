from __future__ import annotations

import asyncio
import json
import threading
from typing import Any

import pytest

from synclith import (
    ContextMismatchError,
    ProtocolError,
    StaleReferenceError,
    Synclith,
    View,
)

from .conftest import ALICE, BOB, EVE, User


def build(**options: Any) -> Synclith[User]:
    return Synclith(identify=lambda user: f"{user.org}:{user.id}", secret="test", **options)


@pytest.fixture
def sync() -> Synclith[User]:
    sync = build()
    sync.register("countries", lambda: ["KZ", "DE"])
    sync.register(
        "departments", lambda view: [f"{view.partition}-hq"], partition=lambda user: user.org
    )
    sync.register(
        "limits",
        lambda view: {"role": view.scope},
        scope=lambda user: user.role,
        access=lambda user: user.role != "guest",
    )
    return sync


async def ask(
    sync: Synclith[User], user: User, known: dict[str, str | None], **options: Any
) -> Any:
    return json.loads(await sync.sync(user, known, **options))


async def test_first_load_returns_everything_in_one_response(sync: Synclith[User]) -> None:
    answer = await ask(sync, ALICE, {"countries": None, "departments": None, "limits": None})
    assert answer["changed"]["countries"]["data"] == ["KZ", "DE"]
    assert answer["changed"]["departments"]["data"] == ["acme-hq"]
    assert answer["changed"]["limits"]["data"] == {"role": "manager"}
    assert answer["current"] == answer["unavailable"] == answer["failed"] == []


async def test_unchanged_datasets_are_confirmed_without_data(sync: Synclith[User]) -> None:
    versions = await sync.versions(ALICE)
    body = await sync.sync(ALICE, versions)
    assert sorted(json.loads(body)["current"]) == ["countries", "departments", "limits"]
    assert b"data" not in body


async def test_only_changed_datasets_are_sent(sync: Synclith[User]) -> None:
    versions = await sync.versions(ALICE)
    sync.bump("countries")
    answer = await ask(sync, ALICE, versions)
    assert list(answer["changed"]) == ["countries"]
    assert sorted(answer["current"]) == ["departments", "limits"]


async def test_check_without_data(sync: Synclith[User]) -> None:
    answer = await ask(sync, ALICE, {"countries": None}, include_data=False)
    assert answer["changed"]["countries"] == {"version": (await sync.versions(ALICE))["countries"]}


async def test_client_ahead_of_the_server_is_neither_confirmed_nor_downgraded(
    sync: Synclith[User],
) -> None:
    sync.bump("countries")
    current = (await sync.versions(ALICE))["countries"]
    ahead = current.rsplit(".", 1)[0] + ".99"
    answer = await ask(sync, ALICE, {"countries": ahead})
    assert answer["ahead"] == ["countries"]
    assert answer["current"] == []
    assert answer["changed"] == {}


@pytest.mark.parametrize("garbage", ["", "nonsense", "e.1.0.x", "x" * 5000])
async def test_malformed_version_is_treated_as_missing(sync: Synclith[User], garbage: str) -> None:
    answer = await ask(sync, ALICE, {"countries": garbage})
    assert "data" in answer["changed"]["countries"]


async def test_partitions_are_versioned_independently(sync: Synclith[User]) -> None:
    acme, globex = await sync.versions(ALICE), await sync.versions(EVE)
    sync.bump("departments", partition="acme")
    assert (await sync.versions(ALICE))["departments"] != acme["departments"]
    assert (await sync.versions(EVE))["departments"] == globex["departments"]


async def test_bump_without_partition_affects_every_partition(sync: Synclith[User]) -> None:
    sync.bump("departments", partition="acme")
    acme, globex = await sync.versions(ALICE), await sync.versions(EVE)
    sync.bump("departments")
    assert (await sync.versions(ALICE))["departments"] != acme["departments"]
    assert (await sync.versions(EVE))["departments"] != globex["departments"]


async def test_partition_named_like_the_shared_counter_stays_separate() -> None:
    sync = build()
    sync.register("d", lambda view: view.partition, partition=lambda user: user.org)
    star, other = User("a", org="*"), User("b", org="other")
    before = (await sync.versions(other))["d"]
    sync.bump("d", partition="*")
    assert (await sync.versions(other))["d"] == before
    assert (await sync.versions(star))["d"].endswith(".1")


async def test_role_change_produces_an_incomparable_version(sync: Synclith[User]) -> None:
    clerk = User("alice", role="clerk")
    manager = User("alice", role="manager")
    known = await sync.versions(manager)
    answer = await ask(sync, clerk, known)
    assert answer["changed"]["limits"]["data"] == {"role": "clerk"}
    assert sorted(answer["current"]) == ["countries", "departments"]


async def test_forbidden_and_unknown_datasets_look_the_same(sync: Synclith[User]) -> None:
    guest = User("mallory", role="guest")
    answer = await ask(sync, guest, {"limits": None, "no-such-thing": None})
    assert sorted(answer["unavailable"]) == ["limits", "no-such-thing"]
    assert "limits" not in await sync.versions(guest)
    assert await sync.fetch(guest, "limits") is None


async def test_loader_failure_is_isolated(sync: Synclith[User]) -> None:
    def broken() -> None:
        raise RuntimeError("database password is hunter2")

    sync.register("broken", broken)
    body = await sync.sync(ALICE, {"broken": None, "countries": None})
    answer = json.loads(body)
    assert answer["failed"] == ["broken"]
    assert answer["changed"]["countries"]["data"] == ["KZ", "DE"]
    assert b"hunter2" not in body
    assert sync.metrics.snapshot()["load_failures"] == 1


@pytest.mark.parametrize("value", [float("nan"), float("inf"), object()])
async def test_data_that_is_not_json_affects_only_its_own_dataset(
    sync: Synclith[User], value: object
) -> None:
    sync.register("odd", lambda: [value])

    def reject(constant: str) -> None:
        raise AssertionError(f"{constant} is not valid JSON")

    body = await sync.sync(ALICE, {"odd": None, "countries": None})
    answer = json.loads(body, parse_constant=reject)
    assert answer["failed"] == ["odd"]
    assert answer["changed"]["countries"]["data"] == ["KZ", "DE"]


async def test_concurrent_requests_share_one_loader_call() -> None:
    calls = 0

    async def slow() -> list[int]:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.02)
        return [calls]

    sync = build()
    sync.register("slow", slow)
    answers = await asyncio.gather(*(ask(sync, ALICE, {"slow": None}) for _ in range(50)))
    assert calls == 1
    assert all(answer == answers[0] for answer in answers)


async def test_cancelled_request_does_not_cancel_the_shared_load() -> None:
    release = asyncio.Event()

    async def slow() -> str:
        await release.wait()
        return "ok"

    sync = build()
    sync.register("slow", slow)
    first = asyncio.create_task(ask(sync, ALICE, {"slow": None}))
    second = asyncio.create_task(ask(sync, BOB, {"slow": None}))
    await asyncio.sleep(0.01)
    first.cancel()
    await asyncio.sleep(0)
    release.set()
    assert (await second)["changed"]["slow"]["data"] == "ok"


async def test_payload_cache_never_crosses_scopes_or_versions() -> None:
    value = {"n": 1}
    sync = build()
    sync.register("d", lambda view: [view.scope, value["n"]], scope=lambda user: user.id)
    assert (await ask(sync, ALICE, {"d": None}))["changed"]["d"]["data"] == ["alice", 1]
    assert (await ask(sync, BOB, {"d": None}))["changed"]["d"]["data"] == ["bob", 1]
    value["n"] = 2
    sync.bump("d")
    assert (await ask(sync, ALICE, {"d": None}))["changed"]["d"]["data"] == ["alice", 2]


async def test_scope_changed_by_the_application_does_not_change_the_data() -> None:
    """The loader waits for its turn, and gets the scope that the version was made for."""
    release = asyncio.Event()
    grants = {"alice": {"read"}, "bob": {"read"}}
    sync = build(max_concurrent_loads=1)

    async def slow() -> None:
        await release.wait()

    sync.register("slow", slow)
    sync.register("d", lambda view: sorted(view.scope), scope=lambda user: grants[user.id])
    busy = asyncio.create_task(sync.fetch(ALICE, "slow"))
    await asyncio.sleep(0.01)
    loading = asyncio.create_task(sync.fetch(ALICE, "d"))
    await asyncio.sleep(0.01)
    grants["alice"].add("admin")
    release.set()
    await asyncio.gather(busy, loading)
    answer = await sync.fetch(BOB, "d")
    assert answer is not None
    assert json.loads(answer[1]) == ["read"]


async def test_dataset_registered_again_does_not_get_the_data_of_its_predecessor() -> None:
    release = asyncio.Event()

    async def slow() -> str:
        await release.wait()
        return "second"

    sync = build()

    async def data() -> str:
        answer = await sync.fetch(ALICE, "d")
        assert answer is not None
        return str(json.loads(answer[1]))

    sync.register("d", lambda: "first")
    assert await data() == "first"
    sync.unregister("d")
    sync.register("d", slow)
    loading = asyncio.create_task(data())
    await asyncio.sleep(0.01)
    sync.unregister("d")
    sync.register("d", lambda: "third")
    assert await data() == "third"
    release.set()
    assert await loading == "second"
    assert await data() == "third"


async def test_payload_cache_is_bounded() -> None:
    sync = build(payload_cache_size=3)
    sync.register("d", lambda view: view.scope, scope=lambda user: user.id)
    for index in range(10):
        await ask(sync, User(f"u{index}"), {"d": None})
    assert len(sync._payloads) == 3


async def test_version_is_read_before_the_data() -> None:
    """A change landing during a load may only cause an extra refresh, never a missed one."""
    sync = build()
    value = {"n": 1}

    def load() -> int:
        result = value["n"]
        if result == 1:
            value["n"] = 2
            sync.bump("d")
        return result

    sync.register("d", load)
    first = (await ask(sync, ALICE, {"d": None}))["changed"]["d"]
    assert first["data"] == 1
    second = await ask(sync, ALICE, {"d": first["version"]})
    assert second["changed"]["d"]["data"] == 2


def test_loader_must_accept_a_view_when_the_data_depends_on_one() -> None:
    with pytest.raises(ValueError, match="must accept a View"):
        build().register("d", lambda: [], scope=lambda user: user.role)


def test_loaders_receive_no_principal() -> None:
    assert set(View.__dataclass_fields__) == {"dataset", "partition", "scope"}


def test_registration_and_bump_reject_mistakes(sync: Synclith[User]) -> None:
    with pytest.raises(ValueError, match="already registered"):
        sync.register("countries", list)
    with pytest.raises(KeyError):
        sync.bump("countres")
    with pytest.raises(ValueError, match="not partitioned"):
        sync.bump("countries", partition="acme")


async def test_scope_sets_are_order_independent() -> None:
    sync = build()
    sync.register("d", lambda view: sorted(view.scope), scope=lambda user: user.grants)
    a = await sync.versions(User("a", grants=frozenset({"x", "y"})))
    b = await sync.versions(User("b", grants=frozenset({"y", "x"})))
    assert a == b


def test_keys_of_a_scope_are_sorted_as_text() -> None:
    """They are text in every other language, where 10 comes before 2."""
    sync = build()
    numbers = sync._digest("scope", "d", None, {1: "a", 2: {True: 1}, 10: [{3: 1, 20: 2}]})
    text = sync._digest("scope", "d", None, {"1": "a", "2": {"true": 1}, "10": [{"3": 1, "20": 2}]})
    assert numbers == text
    nested = {("menu", frozenset({"write", "read"})), ("bar", frozenset())}
    assert sync._digest("scope", "d", None, nested) == sync._digest(
        "scope", "d", None, [["bar", []], ["menu", ["read", "write"]]]
    )
    with pytest.raises(TypeError, match="same as text"):
        sync._digest("scope", "d", None, {1: "a", "1": "b"})
    with pytest.raises(TypeError):
        sync._digest("scope", "d", None, object())


async def test_versions_do_not_reveal_scopes_or_identities(sync: Synclith[User]) -> None:
    exposed = json.dumps([await sync.versions(ALICE), sync.context_key(ALICE)])
    for secret in ("alice", "acme", "manager"):
        assert secret not in exposed


def test_context_keys_differ_per_identity_and_secret(sync: Synclith[User]) -> None:
    other: Synclith[User] = Synclith(identify=lambda user: f"{user.org}:{user.id}", secret="b")
    keys = {sync.context_key(ALICE), sync.context_key(BOB), other.context_key(ALICE)}
    assert len(keys) == 3
    promoted = User("alice", role="admin")
    assert sync.context_key(promoted) == sync.context_key(ALICE)


async def test_requests_for_another_context_are_refused(sync: Synclith[User]) -> None:
    payload = {"protocol": 1, "context": sync.context_key(ALICE), "known": {"countries": None}}
    assert b"KZ" in await sync.handle_sync(ALICE, payload)
    with pytest.raises(ContextMismatchError):
        await sync.handle_sync(BOB, payload)


@pytest.mark.parametrize(
    ("change", "code"),
    [
        ({"protocol": 2}, "unsupported_protocol"),
        ({"protocol": True}, "unsupported_protocol"),
        ({"context": "\ud800"}, "context_mismatch"),
        ({"known": ["countries"]}, "bad_request"),
        ({"known": {"countries": 5}}, "bad_request"),
        ({"known": {str(index): None for index in range(501)}}, "bad_request"),
        ({"context": None}, "context_mismatch"),
    ],
)
async def test_invalid_requests(sync: Synclith[User], change: dict, code: str) -> None:
    payload = {"protocol": 1, "context": sync.context_key(ALICE), "known": {}, **change}
    with pytest.raises(ProtocolError) as error:
        await sync.handle_sync(ALICE, payload)
    assert error.value.code == code


async def test_require_current(sync: Synclith[User]) -> None:
    versions = await sync.versions(ALICE)
    sync.require_current(ALICE, versions, datasets=["countries", "limits"])
    sync.bump("countries")
    with pytest.raises(StaleReferenceError) as error:
        sync.require_current(ALICE, versions, datasets=["countries", "limits"])
    assert error.value.datasets == {"countries": (await sync.versions(ALICE))["countries"]}


async def test_require_current_rejects_missing_claims_and_lost_access(
    sync: Synclith[User],
) -> None:
    versions = await sync.versions(ALICE)
    with pytest.raises(StaleReferenceError):
        sync.require_current(ALICE, {}, datasets=["countries"])
    with pytest.raises(StaleReferenceError) as error:
        sync.require_current(User("alice", role="guest"), versions, datasets=["limits"])
    assert error.value.datasets == {"limits": None}


async def test_rotating_the_epoch_invalidates_every_version(sync: Synclith[User]) -> None:
    versions = await sync.versions(ALICE)
    await sync.rotate_epoch()
    answer = await ask(sync, ALICE, versions)
    assert set(answer["changed"]) == {"countries", "departments", "limits"}


async def test_metrics_hook_cannot_break_requests() -> None:
    seen: list[str] = []

    def hook(name: str, _details: Any) -> None:
        seen.append(name)
        raise RuntimeError("monitoring is down")

    sync = build(on_event=hook)
    sync.register("d", lambda: 1)
    await ask(sync, ALICE, {"d": None})
    assert {"sync_requests", "loads", "load_seconds", "datasets_changed"} <= set(seen)


async def test_memory_store_counts_concurrent_bumps() -> None:
    sync = build()
    sync.register("d", lambda: 1)
    threads = [
        threading.Thread(target=lambda: [sync.bump("d") for _ in range(200)]) for _ in range(8)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert (await sync.versions(ALICE))["d"].endswith(".1600")
