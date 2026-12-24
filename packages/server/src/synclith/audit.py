"""What an audit concludes from what a loader has returned."""

from __future__ import annotations

import json
from typing import Any


def has_changed(before: bytes, now: bytes, again: bytes) -> bool:
    """Whether a payload has certainly changed since ``before``.

    ``now`` is different. If the loader has returned something else ``again``, it does so each
    time. And if only the order is another one, a database may have returned the same rows in
    another order, as they do when a query does not sort them.
    """
    content = _fingerprint(now)
    return content != _fingerprint(before) and (again == now or content == _fingerprint(again))


def _fingerprint(payload: bytes) -> str:
    return _canonical(json.loads(payload))


def _canonical(value: Any, *, is_row: bool = False) -> str:
    # Text instead of values, because 1 == True == 1.0 in Python.
    if isinstance(value, dict):
        members = (f"{json.dumps(key)}:{_canonical(value[key])}" for key in sorted(value))
        return "{" + ",".join(members) + "}"
    if isinstance(value, list):
        # A list in a list is a row, and its values have fixed places. One of them may be a list
        # in turn, for example of tags.
        items = [_canonical(member, is_row=not is_row) for member in value]
        return "[" + ",".join(items if is_row else sorted(items)) + "]"
    return json.dumps(value)
