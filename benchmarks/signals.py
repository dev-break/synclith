"""How long a commit takes to be announced by another process, with and without signals.

    python benchmarks/signals.py postgresql+psycopg://user:password@localhost/database

The database should be a disposable one. Two servers with a connection pool of their own stand for
two processes. What is measured is the time from the commit in one of them to the message that the
other one sends to its client.
"""

from __future__ import annotations

import asyncio
import random
import sys
import time
from typing import Any

from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore

REPETITIONS = 40


def process(url: str, notify: bool) -> tuple[Synclith[str], Any]:
    engine = create_engine(url)
    store = SQLAlchemyVersionStore(engine, prefix="benchmark_", notify=notify)
    store.create_tables()
    sync: Synclith[str] = Synclith(store, identify=str)
    sync.register("countries", lambda: [])
    return sync, engine


async def measure(url: str, notify: bool) -> list[float]:
    (reader, reading), (writer, writing) = process(url, notify), process(url, notify)
    arrived: asyncio.Queue[tuple[str, float]] = asyncio.Queue()

    async def send(message: dict[str, Any]) -> None:
        arrived.put_nowait((message["type"], time.perf_counter()))

    def commit() -> float:
        with Session(writing) as session, session.begin():
            writer.bump("countries", tx=session)
        return time.perf_counter()

    delays = []
    async with reader.connect("user", send):
        await asyncio.sleep(1.5)
        for _ in range(REPETITIONS):
            # Anywhere between two polls, which are a second apart.
            await asyncio.sleep(random.uniform(0.2, 1.2))
            while not arrived.empty():
                arrived.get_nowait()
            committed = await asyncio.to_thread(commit)
            while True:
                kind, at = await arrived.get()
                if kind == "changed":
                    break
            delays.append(max(0.0, at - committed) * 1000)
    reading.dispose()
    writing.dispose()
    return sorted(delays)


async def main() -> None:
    for notify in (False, True):
        delays = await measure(sys.argv[1], notify)
        median, p95 = delays[len(delays) // 2], delays[int(len(delays) * 0.95)]
        name = "With signals" if notify else "Polling once per second"
        print(f"{name}: median {median:.1f} ms, p95 {p95:.1f} ms, {len(delays)} commits")


if __name__ == "__main__":
    asyncio.run(main())
