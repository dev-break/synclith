"""Version stamps.

A stamp identifies one immutable state of one dataset *as seen by one audience*::

    <epoch>.<schema>.<scope>.<revision>
    k3v9x2ab.1.7f3a2c19d04be581.42

* ``epoch`` changes when the version store is recreated or restored from a backup.
* ``schema`` is the structure version declared by the application.
* ``scope`` is an opaque digest of the partition and access scope the data depends on.
* ``revision`` grows by at least one with every committed change.

Two stamps can be *ordered* only when the first three parts match. Everything else is
incomparable: the copies describe different things, and neither is "newer".
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

_STAMP = re.compile(r"([a-z0-9]{1,32})\.([0-9]{1,9})\.([a-f0-9]{1,64})\.([0-9]{1,15})")

Relation = Literal["same", "newer", "older", "incomparable"]


@dataclass(frozen=True, slots=True)
class Version:
    epoch: str
    schema: int
    scope: str
    revision: int

    def __str__(self) -> str:
        return f"{self.epoch}.{self.schema}.{self.scope}.{self.revision}"

    @classmethod
    def parse(cls, value: object) -> Version | None:
        """Parse a stamp, returning ``None`` for anything malformed.

        A malformed stamp simply means "the client has nothing we can compare against",
        so callers treat it as a missing copy instead of failing the request.
        """
        if not isinstance(value, str):
            return None
        match = _STAMP.fullmatch(value)
        if match is None:
            return None
        epoch, schema, scope, revision = match.groups()
        return cls(epoch, int(schema), scope, int(revision))

    def relation_to(self, other: Version) -> Relation:
        """Describe how ``self`` relates to ``other``."""
        if (self.epoch, self.schema, self.scope) != (other.epoch, other.schema, other.scope):
            return "incomparable"
        if self.revision == other.revision:
            return "same"
        return "newer" if self.revision > other.revision else "older"
