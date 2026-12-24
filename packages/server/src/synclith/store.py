"""Version stores: the single source of truth for "what is the current revision?"."""

from __future__ import annotations

import secrets
import threading
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

#: Counter shared by every partition of a dataset.
ALL_PARTITIONS = "*"

RevisionKey = tuple[str, str]
"""``(partition key, dataset)``."""


def new_epoch() -> str:
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    return "".join(secrets.choice(alphabet) for _ in range(8))


def partition_key(partition: str | None) -> str:
    """Encode a partition so that user values can never collide with ``ALL_PARTITIONS``."""
    return ALL_PARTITIONS if partition is None else f"={partition}"


def access_key(identity: str) -> str:
    """Counter that is bumped when the permissions of one identity change."""
    return f"@{identity}"


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Committed revisions, read in a single statement."""

    epoch: str
    revisions: Mapping[RevisionKey, int] = field(default_factory=dict)

    def revision(self, dataset: str, partition: str | None) -> int:
        """Return the effective revision of a dataset inside a partition.

        It is the sum of the shared counter and the partition's own counter. Both only
        ever grow, so the sum is monotonic, and a change that affects every partition is
        one row update instead of one per partition.
        """
        total = self.revisions.get((ALL_PARTITIONS, dataset), 0)
        if partition is not None:
            total += self.revisions.get((partition_key(partition), dataset), 0)
        return total


class VersionStore(Protocol):
    """What the core needs from a store.

    ``tx`` is whatever the store uses to join the caller's transaction (a SQLAlchemy
    session or connection for the bundled SQL store, nothing for the in-memory one).

    Three more methods are optional:

    * ``async bump_alone(keys)`` increases revisions in a transaction of its own, for data
      that has been committed already. Audits need it to repair what they find.
    * ``call_after_commit(tx, callback)`` runs ``callback`` once ``tx`` has committed, and
      returns whether that is possible. Changes are then announced without waiting for the
      next poll.
    * ``async listen(changed)`` calls ``changed`` whenever another process may have committed
      something, and once when it begins to hear of it. It runs until it is cancelled, and
      raises when it can no longer hear anything. ``None`` instead of a method means the same as
      nothing. Polling goes on in any case.
    """

    async def read(self, partitions: Collection[str]) -> Snapshot:
        """Read committed revisions for the given partition keys."""
        ...

    def read_locked(
        self, partitions: Collection[str], datasets: Collection[str], tx: Any
    ) -> Snapshot:
        """Read revisions inside ``tx`` and keep them from changing until it ends."""
        ...

    def bump(self, keys: Iterable[RevisionKey], tx: Any) -> None:
        """Increase revisions as part of ``tx``."""
        ...

    async def rotate_epoch(self) -> str:
        """Invalidate every version handed out so far."""
        ...


class MemoryVersionStore:
    """Keeps revisions in process memory.

    Suitable for tests and for single-process services whose reference data lives in code
    or configuration. Every restart begins a new epoch, so clients re-download once.
    Do not use it with several workers: each one would count on its own.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._epoch = new_epoch()
        self._revisions: dict[RevisionKey, int] = {}

    async def read(self, partitions: Collection[str]) -> Snapshot:
        return self._read(partitions)

    def read_locked(
        self, partitions: Collection[str], datasets: Collection[str], tx: Any = None
    ) -> Snapshot:
        self._reject(tx)
        return self._read(partitions)

    def bump(self, keys: Iterable[RevisionKey], tx: Any = None) -> None:
        self._reject(tx)
        with self._lock:
            for key in keys:
                self._revisions[key] = self._revisions.get(key, 0) + 1

    async def bump_alone(self, keys: Iterable[RevisionKey]) -> None:
        """Increase revisions. Without transactions, this is the same as :meth:`bump`."""
        self.bump(keys)

    @staticmethod
    def _reject(tx: Any) -> None:
        if tx is not None:
            # Ignoring it would publish the version before the data is committed. Clients
            # would keep the old data under the new version, and nothing would repair that.
            raise TypeError(
                "MemoryVersionStore cannot join a transaction. Use "
                "synclith.sqlalchemy.SQLAlchemyVersionStore for data that lives in a database."
            )

    async def rotate_epoch(self) -> str:
        with self._lock:
            self._epoch = new_epoch()
            return self._epoch

    def _read(self, partitions: Collection[str]) -> Snapshot:
        wanted = set(partitions)
        with self._lock:
            return Snapshot(
                self._epoch,
                {key: value for key, value in self._revisions.items() if key[0] in wanted},
            )
