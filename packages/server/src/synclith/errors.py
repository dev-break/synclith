"""Exceptions raised by Synclith."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


class SynclithError(Exception):
    """Base class for every error raised by the library."""


class ProtocolError(SynclithError):
    """The client sent a request that does not follow the sync protocol."""

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status

    def to_dict(self) -> dict[str, Any]:
        return {"error": {"code": self.code, "message": self.message}}


class ContextMismatchError(ProtocolError):
    """The request was issued on behalf of a different principal than the authenticated one.

    This happens when a browser tab still believes user A is signed in while the
    cookie jar already belongs to user B. Answering would put B's data into A's cache.
    """

    def __init__(self) -> None:
        super().__init__(
            "context_mismatch",
            "The authenticated session does not match the client's cache context.",
            status=409,
        )


class StaleReferenceError(SynclithError):
    """A business operation relied on reference data that is no longer current.

    ``datasets`` maps each offending dataset to its current version, or to ``None``
    when the dataset is not available to the principal any more.
    """

    status = 409

    def __init__(self, datasets: Mapping[str, str | None]) -> None:
        self.datasets = dict(datasets)
        super().__init__(f"Reference data is out of date: {', '.join(sorted(self.datasets))}")

    def to_dict(self) -> dict[str, Any]:
        """Return the response body understood by ``client.resolveStale()``."""
        return {
            "error": {
                "code": "stale_reference",
                "message": str(self),
                "datasets": self.datasets,
            }
        }
