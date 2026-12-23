from __future__ import annotations

import json
from pathlib import Path

import pytest
from hypothesis import given
from hypothesis import strategies as st

from synclith import Version

VECTORS = json.loads(
    (Path(__file__).parents[3] / "protocol" / "version-vectors.json").read_text()
    if (Path(__file__).parents[3] / "protocol").exists()
    else '{"valid":[],"invalid":[],"relations":[]}'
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
