from __future__ import annotations

import json
from pathlib import Path

import pytest
from hypothesis import given
from hypothesis import strategies as st

from synclith import Synclith, Version

PROTOCOL = Path(__file__).parents[3] / "protocol"
VECTORS = json.loads(
    (PROTOCOL / "version-vectors.json").read_text()
    if PROTOCOL.exists()
    else '{"valid":[],"invalid":[],"relations":[]}'
)
DIGESTS = json.loads(
    (PROTOCOL / "digest-vectors.json").read_text()
    if PROTOCOL.exists()
    else '{"contexts":[],"scopes":[],"sets":[]}'
)


@pytest.mark.parametrize("vector", VECTORS["valid"], ids=lambda v: v["stamp"])
def test_parses_and_formats_valid_stamps(vector: dict) -> None:
    version = Version.parse(vector["stamp"])
    assert version == Version(
        vector["epoch"], vector["schema"], vector["scope"], vector["revision"]
    )
    assert str(version) == vector["stamp"]


@pytest.mark.parametrize("stamp", VECTORS["invalid"], ids=repr)
def test_rejects_malformed_stamps(stamp: object) -> None:
    assert Version.parse(stamp) is None


@pytest.mark.parametrize("vector", VECTORS["relations"], ids=lambda v: f"{v['a']}~{v['b']}")
def test_orders_only_comparable_stamps(vector: dict) -> None:
    a, b = Version.parse(vector["a"]), Version.parse(vector["b"])
    assert a is not None
    assert b is not None
    assert a.relation_to(b) == vector["relation"]


def server(vector: dict) -> Synclith[None]:
    return Synclith(identify=lambda _user: vector["identity"], secret=vector["secret"])


@pytest.mark.parametrize("vector", DIGESTS["contexts"], ids=lambda v: repr(v["identity"]))
def test_context_keys_are_the_same_in_every_language(vector: dict) -> None:
    assert server(vector).context_key(None) == vector["key"]


@pytest.mark.parametrize(
    "vector", [*DIGESTS["scopes"], *DIGESTS["sets"]], ids=lambda v: v["digest"]
)
async def test_scopes_are_the_same_in_every_language(vector: dict) -> None:
    scope = set(vector["members"]) if "members" in vector else vector["scope"]
    sync = server({**vector, "identity": "somebody"})
    sync.register(
        vector["dataset"],
        lambda view: None,
        partition=None if vector["partition"] is None else lambda _user: vector["partition"],
        scope=lambda _user: scope,
    )
    version = Version.parse((await sync.versions(None))[vector["dataset"]])
    assert version is not None
    assert version.scope == vector["digest"]


stamps = st.builds(
    Version,
    st.sampled_from(["e1", "e2"]),
    st.integers(1, 2),
    st.sampled_from(["0", "ab"]),
    st.integers(0, 5),
)


@given(stamps, stamps)
def test_relation_is_antisymmetric(a: Version, b: Version) -> None:
    opposite = {"same": "same", "newer": "older", "older": "newer", "incomparable": "incomparable"}
    assert b.relation_to(a) == opposite[a.relation_to(b)]
    assert Version.parse(str(a)) == a
