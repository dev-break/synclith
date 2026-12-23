"""In-process counters and an event hook for external monitoring systems."""

from __future__ import annotations

import logging
import threading
from collections import Counter
from collections.abc import Callable, Mapping
from typing import Any

logger = logging.getLogger("synclith")

EventHook = Callable[[str, Mapping[str, Any]], None]


class Metrics:
    """Counts what the server does.

    ``snapshot()`` is meant for a metrics endpoint; ``on_event`` for pushing into
    Prometheus, StatsD, OpenTelemetry or a log as things happen.
    """

    def __init__(self, on_event: EventHook | None = None) -> None:
        self._lock = threading.Lock()
        self._counters: Counter[str] = Counter()
        self._hook = on_event

    def record(self, name: str, amount: float = 1, **details: Any) -> None:
        with self._lock:
            self._counters[name] += amount  # type: ignore[assignment]
        if self._hook is not None:
            try:
                self._hook(name, {"amount": amount, **details})
            except Exception:
                logger.exception("Synclith metrics hook failed for %r", name)

    def snapshot(self) -> dict[str, float]:
        with self._lock:
            return dict(self._counters)
