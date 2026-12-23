from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _integer(name: str, default: int, *, low: int = 0, high: int = 10**9) -> int:
    raw = os.environ.get(name, "")
    try:
        value = int(raw) if raw else default
    except ValueError:
        raise SystemExit(f"{name} must be an integer, got {raw!r}") from None
    if not low <= value <= high:
        raise SystemExit(f"{name} must be between {low} and {high}, got {value}")
    return value


def _url(name: str) -> str | None:
    value = os.environ.get(name, "").strip()
    if value and not value.startswith(("https://", "http://")):
        raise SystemExit(f"{name} must start with https:// or http://, got {value!r}")
    return value or None


@dataclass(frozen=True)
class Settings:
    """Configuration from environment variables. Every value has a working default."""

    database_path: Path = field(
        default_factory=lambda: Path(os.environ.get("DATABASE_PATH", "./halden.db"))
    )
    static_dir: Path | None = field(
        default_factory=lambda: Path(p) if (p := os.environ.get("STATIC_DIR")) else None
    )
    workspace_ttl_hours: int = field(
        default_factory=lambda: _integer("WORKSPACE_TTL_HOURS", 24, low=1, high=24 * 365)
    )
    max_workspaces: int = field(
        default_factory=lambda: _integer("MAX_WORKSPACES", 300, low=1, high=10_000)
    )
    default_latency_ms: int = field(
        default_factory=lambda: _integer("SIMULATED_LATENCY_MS", 0, high=2000)
    )
    #: Address of the other demo. The interface links to it if set.
    counterpart_url: str | None = field(default_factory=lambda: _url("COUNTERPART_URL"))
    #: Serialized datasets kept in memory by the Synclith demo. Benchmarks set it to 0.
    payload_cache_size: int = field(
        default_factory=lambda: _integer("PAYLOAD_CACHE_SIZE", 256, high=100_000)
    )
    secret: str = field(default_factory=lambda: os.environ.get("SYNCLITH_SECRET", ""))
