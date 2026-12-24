"""Synclith: reference data, always in sync.

The core has no dependencies. Optional modules:

* :mod:`synclith.sqlalchemy` stores versions next to your data and tracks changes.
* :mod:`synclith.starlette` serves the protocol from Starlette or FastAPI.
"""

from .core import PROTOCOL_VERSION, Dataset, Synclith, View
from .errors import ContextMismatchError, ProtocolError, StaleReferenceError, SynclithError
from .hub import Connection
from .metrics import Metrics
from .store import MemoryVersionStore, Snapshot, VersionStore
from .version import Version

__version__ = "1.2.0"

__all__ = [
    "PROTOCOL_VERSION",
    "Connection",
    "ContextMismatchError",
    "Dataset",
    "MemoryVersionStore",
    "Metrics",
    "ProtocolError",
    "Snapshot",
    "StaleReferenceError",
    "Synclith",
    "SynclithError",
    "Version",
    "VersionStore",
    "View",
]
