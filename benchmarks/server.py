"""Measures what reference data costs the server, without a browser.

    python benchmarks/server.py [--rounds 300] [--clients 100 500 1000]

See docs/benchmarks.md for the method.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import platform
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx2 as httpx
import psutil
from websockets.asyncio.client import ClientConnection, connect

ROOT = Path(__file__).resolve().parents[1]


class App:
    def __init__(self, name: str, port: int, **environment: str) -> None:
        self.name = name
        self.url = f"http://127.0.0.1:{port}"
        self.directory = tempfile.TemporaryDirectory()
        self.process = subprocess.Popen(
            [
                *(sys.executable, "-m", "uvicorn", "--app-dir", f"apps/{name}/server", "main:app"),
                *("--port", str(port), "--log-level", "warning"),
            ],
            cwd=ROOT,
            env={
                **os.environ,
                "DATABASE_PATH": f"{self.directory.name}/halden.db",
                **environment,
            },
        )
        self.stats = psutil.Process(self.process.pid)

    async def ready(self) -> httpx.AsyncClient:
        client = httpx.AsyncClient(base_url=self.url, timeout=30)
        for _ in range(100):
            try:
                (await client.get("/healthz")).raise_for_status()
                break
            except httpx.TransportError:
                await asyncio.sleep(0.1)
        response = await client.post("/api/session", json={"userId": "ines"})
        response.raise_for_status()
        self.session = response.json()
        return client

    def cpu(self) -> float:
        """CPU seconds the server process has used so far."""
        times = self.stats.cpu_times()
        return float(times.user + times.system)

    def stop(self) -> None:
        self.process.terminate()
        self.process.wait()
        self.directory.cleanup()


def summarize(values: list[float]) -> dict[str, float]:
    ordered = sorted(values)

    def at(p: float) -> float:
        return round(ordered[max(0, math.ceil(p * len(ordered)) - 1)], 2)

    return {"n": len(ordered), "median": at(0.5), "p95": at(0.95), "max": at(1)}


async def measure_loads(rounds: int, port: int) -> list[dict[str, Any]]:
    """Server CPU and time for everything one page load needs, one load after another."""
    baseline, optimized = App("baseline", port), App("optimized", port + 1)
    uncached = App("optimized", port + 2, PAYLOAD_CACHE_SIZE="0")
    rows = []
    try:
        plain, synced, raw = [await app.ready() for app in (baseline, optimized, uncached)]
        names: list[str] = baseline.session["datasets"]

        async def every_dataset() -> None:
            responses = await asyncio.gather(*(plain.get(f"/api/reference/{n}") for n in names))
            assert all(response.status_code == 200 for response in responses)

        async def ask(
            app: App, client: httpx.AsyncClient, known: dict[str, str | None]
        ) -> dict[str, Any]:
            body = {"protocol": 1, "context": app.session["context"], "known": known}
            response = await client.post("/api/synclith/sync", json=body)
            assert response.status_code == 200
            result: dict[str, Any] = response.json()
            return result

        async def first_load() -> None:
            answer = await ask(optimized, synced, dict.fromkeys(names))
            assert len(answer["changed"]) == len(names)

        async def first_load_from_database() -> None:
            answer = await ask(uncached, raw, dict.fromkeys(names))
            assert len(answer["changed"]) == len(names)

        versions = (await synced.get("/api/synclith/manifest")).json()["versions"]

        async def check() -> None:
            assert len((await ask(optimized, synced, versions))["current"]) == len(names)

        for label, app, action in (
            ("Baseline: 15 requests", baseline, every_dataset),
            (
                "Synclith: first load, nothing cached on the server",
                uncached,
                first_load_from_database,
            ),
            ("Synclith: first load, payloads cached on the server", optimized, first_load),
            ("Synclith: everything current", optimized, check),
        ):
            for _ in range(20):
                await action()
            times = []
            cpu = app.cpu()
            for _ in range(rounds):
                started = time.perf_counter()
                await action()
                times.append((time.perf_counter() - started) * 1000)
            cpu_ms = (app.cpu() - cpu) * 1000 / rounds
            row = {"case": label, "cpuMs": round(cpu_ms, 2), "timeMs": summarize(times)}
            rows.append(row)
            print(f"{label}: {row['cpuMs']} ms CPU, {row['timeMs']['median']} ms elapsed")
        await plain.aclose()
        await synced.aclose()
        await raw.aclose()
    finally:
        for app in (baseline, optimized, uncached):
            app.stop()
    return rows


async def measure_fan_out(clients: int, port: int, repeats: int = 5) -> dict[str, Any]:
    """One commit, ``clients`` open connections, and all of them downloading the change."""
    app = App("optimized", port)
    connections: list[ClientConnection] = []
    try:
        http = await app.ready()
        context = app.session["context"]
        cookie = "; ".join(f"{c.name}={c.value}" for c in http.cookies.jar)
        hello = json.dumps({"type": "hello", "protocol": 1, "context": context})

        async def join() -> dict[str, str]:
            connection = await connect(
                app.url.replace("http", "ws") + "/api/synclith/events",
                additional_headers={"Cookie": cookie},
                open_timeout=30,
            )
            connections.append(connection)
            await connection.send(hello)
            versions: dict[str, str] = json.loads(await connection.recv())["versions"]
            return versions

        for start in range(0, clients, 50):
            await asyncio.gather(*(join() for _ in range(min(50, clients - start))))

        await asyncio.sleep(1)
        cpu, started = app.cpu(), time.perf_counter()
        await asyncio.sleep(5)
        idle = (app.cpu() - cpu) / (time.perf_counter() - started) * 100
        memory = app.stats.memory_info().rss / 2**20

        async def next_change(connection: ClientConnection) -> tuple[float, dict[str, str]]:
            while True:
                message = json.loads(await connection.recv())
                if message["type"] == "changed":
                    return time.perf_counter(), message["versions"]

        delivery: list[float] = []
        download: list[float] = []
        cpu_used = []
        limit = asyncio.Semaphore(100)
        for _ in range(repeats):
            waiting = [asyncio.create_task(next_change(connection)) for connection in connections]
            await asyncio.sleep(0.05)
            cpu = app.cpu()
            change = {"datasets": ["payment-terms"]}
            (await http.post("/api/lab/changes", json=change)).raise_for_status()
            committed = time.perf_counter()
            received = await asyncio.gather(*waiting)
            delivery += [max(0.0, at - committed) * 1000 for at, _ in received]

            async def pull(start: float = committed) -> None:
                async with limit:
                    known = {"payment-terms": None}
                    body = {"protocol": 1, "context": context, "known": known}
                    (await http.post("/api/synclith/sync", json=body)).raise_for_status()
                    download.append((time.perf_counter() - start) * 1000)

            await asyncio.gather(*(pull() for _ in connections))
            cpu_used.append((app.cpu() - cpu) * 1000)
        row = {
            "clients": clients,
            "idleCpuPercent": round(idle, 1),
            "memoryMb": round(memory),
            "deliveryMs": summarize(delivery),
            "everyoneUpdatedMs": summarize(download),
            "cpuMsPerChange": round(sorted(cpu_used)[len(cpu_used) // 2]),
        }
        print(
            f"{clients} clients: "
            f"notified {row['deliveryMs']['median']}/{row['deliveryMs']['max']} ms, "
            f"updated {row['everyoneUpdatedMs']['median']}/{row['everyoneUpdatedMs']['max']} ms, "
            f"{row['cpuMsPerChange']} ms CPU per change, idle {row['idleCpuPercent']}% CPU"
        )
        await asyncio.gather(*(connection.close() for connection in connections))
        await http.aclose()
        return row
    finally:
        app.stop()


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=300)
    parser.add_argument("--clients", type=int, nargs="+", default=[100, 500, 1000])
    parser.add_argument("--out", type=Path, default=ROOT / "benchmarks/results/server.json")
    options = parser.parse_args()
    loads = await measure_loads(options.rounds, 8401)
    fan_out = [await measure_fan_out(count, 8410 + i) for i, count in enumerate(options.clients)]
    report = {
        "environment": {
            "date": datetime.now(UTC).date().isoformat(),
            "cpu": platform.processor(),
            "os": platform.platform(),
            "python": platform.python_version(),
            "rounds": options.rounds,
        },
        "loads": loads,
        "fanOut": fan_out,
    }
    options.out.write_text(json.dumps(report, indent=1) + "\n")
    print(f"Written to {options.out}")


if __name__ == "__main__":
    asyncio.run(main())
