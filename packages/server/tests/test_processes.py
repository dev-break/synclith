"""Real server processes sharing one database, reached over real sockets."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

import httpx2 as httpx
import pytest
from sqlalchemy import create_engine, text
from websockets.sync.client import ClientConnection, connect

from .conftest import POSTGRES_URL

CONTEXT_HELLO = {"type": "hello", "protocol": 1}
Start = Callable[..., str]


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


@pytest.fixture(params=["sqlite", pytest.param("postgres", marks=pytest.mark.postgres)])
def database_url(request: pytest.FixtureRequest, tmp_path: Path) -> Iterator[str]:
    if request.param == "sqlite":
        yield f"sqlite:///{tmp_path / 'shared.db'}"
        return
    if POSTGRES_URL is None:
        pytest.skip("SYNCLITH_TEST_POSTGRES_URL is not set")
    schema = f"proc_{uuid.uuid4().hex[:12]}"
    admin = create_engine(POSTGRES_URL)
    with admin.begin() as connection:
        connection.execute(text(f"CREATE SCHEMA {schema}"))
    yield f"{POSTGRES_URL}?options=-csearch_path%3D{schema}"
    with admin.begin() as connection:
        connection.execute(text(f"DROP SCHEMA {schema} CASCADE"))
    admin.dispose()


@pytest.fixture
def start(database_url: str) -> Iterator[Callable[[], tuple[str, subprocess.Popen[bytes]]]]:
    processes: list[subprocess.Popen[bytes]] = []
    environment = {**os.environ, "DATABASE_URL": database_url}
    root = Path(__file__).parents[1]
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from tests.server_app import *; Base.metadata.create_all(engine); "
            "store.create_tables()",
        ],
        cwd=root,
        env=environment,
        check=True,
    )

    def launch() -> tuple[str, subprocess.Popen[bytes]]:
        port = free_port()
        process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "tests.server_app:app", "--port", str(port)],
            cwd=root,
            env=environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        processes.append(process)
        url = f"127.0.0.1:{port}"
        for _ in range(200):
            try:
                httpx.get(f"http://{url}/ref/manifest")
                return url, process
            except httpx.TransportError:
                time.sleep(0.05)
        raise RuntimeError("Server did not start")

    yield launch
    for process in processes:
        process.kill()
        process.wait()


@contextmanager
def subscribe(url: str) -> Iterator[tuple[ClientConnection, dict]]:
    context = httpx.get(f"http://{url}/ref/manifest").json()["context"]
    with connect(f"ws://{url}/ref/events") as connection:
        connection.send(json.dumps({**CONTEXT_HELLO, "context": context}))
        yield connection, json.loads(connection.recv(timeout=5))


def test_change_in_one_process_reaches_clients_of_another(start) -> None:
    (first, _), (second, _) = start(), start()
    with subscribe(second) as (connection, ready):
        httpx.put(f"http://{first}/rates/vat/12").raise_for_status()
        message = json.loads(connection.recv(timeout=5))
        assert message["type"] == "changed"
        assert message["versions"]["rates"] != ready["versions"]["rates"]
        # Both processes agree on the version and serve the same data for it.
        for url in (first, second):
            response = httpx.get(f"http://{url}/ref/datasets/rates")
            assert response.headers["etag"].strip('"') == message["versions"]["rates"]
            assert response.json() == {"vat": 12}


def test_crash_right_after_commit_does_not_hide_the_change(start) -> None:
    """SIGKILL leaves no chance to publish anything. The version table still knows."""
    url, process = start()
    with subscribe(url) as (_, ready):
        httpx.put(f"http://{url}/rates/vat/12").raise_for_status()
        process.send_signal(signal.SIGKILL)
        process.wait()

    url, _ = start()
    with subscribe(url) as (_, after):
        assert after["versions"]["rates"] != ready["versions"]["rates"]
